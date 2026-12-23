import { createHash } from "node:crypto";
import { withFileLock } from "@zcode/shared/node";
import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  type EnterpriseProviderLayer,
  type EnterpriseProviderRegistration,
} from "@zcode/provider";
import {
  enterpriseCurrentPath,
  enterpriseProviderCredentialKey,
  readEnterpriseResources,
  type EnterpriseResources,
} from "@zcode/shared/enterprise-node";
import type { EnterpriseProvider } from "@zcode/shared/enterprise-protocol";

export interface EnterpriseProviderCredentials {
  loadMany(keys: readonly string[]): Promise<Record<string, string | null>>;
  updateMany?(
    changes: Readonly<Record<string, string | null>>,
    options: { assertCurrent: () => void },
  ): Promise<boolean>;
  /** 受管 CLI 启动时 Host 解密桥尚未就绪，只确认密文条目存在。 */
  readonly deferredCredentialFile?: string;
}

export class EnterpriseProviderSource {
  readonly #listeners = new Set<(reason: string) => void>();
  readonly #watchers = new Map<string, FSWatcher>();
  #disposed = false;
  constructor(
    private readonly root: string,
    private readonly credentials: EnterpriseProviderCredentials,
    private readonly watchEnabled: boolean,
  ) {}

  onDidChange(listener: (reason: string) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async read(): Promise<EnterpriseProviderLayer | undefined> {
    const current = await readEnterpriseResources(this.root);
    if (!current) {
      this.#stopWatching();
      return undefined;
    }
    this.#watch(enterpriseCurrentPath(this.root));
    const active = current.providers.filter((provider) => provider.enabled !== false);
    const keys = active
      .filter((item) => item.credentialMode !== "none")
      .map((item) => enterpriseProviderCredentialKey(current, item));
    const configured = await this.#configuredKeys(keys);
    const entries = new Map<string, EnterpriseProviderRegistration>();
    for (const item of active) {
      const providerId = "enterprise:" + current.id + ":" + item.id;
      const key = enterpriseProviderCredentialKey(current, item);
      const credentialMode = item.credentialMode ?? "user-provided";
      const credentialConfigured = credentialMode === "none" || configured.has(key);
      const registration: EnterpriseProviderRegistration = {
        metadata: {
          id: item.id,
          name: item.name,
          credentialMode,
          credentialConfigured,
          defaultModel: item.defaultModel,
        },
        rule: {
          providerId,
          providerName: item.name,
          config: new ProviderConfig({
            group: "standard-personal",
            access: new ApiKeyAccessConfig({ apiKey: "" }),
            api: new ProviderApiConfig(item.api),
            builtinModelIds: item.models.map((model) => model.id),
          }),
        },
        resolve: async ({ modelId, abortSignal }) => {
          abortSignal?.throwIfAborted();
          // 先拒绝已撤回的旧句柄。解密桥返回时复核，以免等待期间切换连接后仍向旧地址发送。
          const active = async () =>
            (await this.#match(current, item))?.models.some((model) => model.id === modelId);
          if (!(await active())) return undefined;
          abortSignal?.throwIfAborted();
          if (credentialMode === "none") return { anonymous: true };
          const value = await this.credentials.loadMany([key]).then(
            (record) => record[key],
            () => undefined,
          );
          abortSignal?.throwIfAborted();
          if (!value?.trim() || !(await active())) return undefined;
          abortSignal?.throwIfAborted();
          return { apiKey: value };
        },
        ...(credentialMode === "user-provided" && this.credentials.updateMany
          ? {
              setCredential: async (value: string | null, assertCurrent: () => void) => {
                if (value !== null && (typeof value !== "string" || !/^[!-~]+$/.test(value.trim())))
                  throw new Error("请填写有效的 API Key");
                // 同步服务退出时先撤回发布点再清理凭据。同一把锁阻止迟到写入留下已退出连接的 Key。
                await withFileLock(enterpriseCurrentPath(this.root), async () => {
                  assertCurrent();
                  if (!(await this.#match(current, item)))
                    throw new Error("企业模型设置已变化，请刷新后重试");
                  const saved = await this.credentials.updateMany!(
                    { [key]: value?.trim() ?? null },
                    { assertCurrent },
                  ).catch(() => false);
                  if (!saved) throw new Error("企业模型凭据保存失败");
                });
              },
            }
          : {}),
      };
      entries.set(providerId, registration);
    }
    const revision = createHash("sha256")
      .update(
        JSON.stringify([current.connectionId, current.id, current.url, active, [...configured]]),
      )
      .digest("hex");
    return { revision, entries };
  }

  async #match(bound: EnterpriseResources, provider: EnterpriseProvider) {
    if (this.#disposed) return;
    const live = await readEnterpriseResources(this.root);
    const item = live?.providers.find((item) => item.id === provider.id && item.enabled !== false);
    if (
      !live ||
      !item ||
      (item.credentialMode ?? "user-provided") !== (provider.credentialMode ?? "user-provided")
    )
      return;
    if (
      enterpriseProviderCredentialKey(bound, provider) !==
      enterpriseProviderCredentialKey(live, item)
    )
      return;
    return item;
  }

  async #configuredKeys(keys: string[]) {
    if (!keys.length) return new Set<string>();
    const file = this.credentials.deferredCredentialFile;
    this.#watch(file ?? join(this.root, "credentials.json"));
    try {
      const record: Record<string, unknown> = file
        ? JSON.parse(await readFile(file, "utf8"))
        : await this.credentials.loadMany(keys);
      return new Set(keys.filter((key) => typeof record[key] === "string" && record[key].trim()));
    } catch {
      // 凭据暂不可读时仅禁用需要凭据的企业连接，个人目录继续可用。
      return new Set<string>();
    }
  }

  #watch(file: string) {
    if (this.#disposed || !this.watchEnabled || this.#watchers.has(file)) return;
    try {
      const watcher = watch(dirname(file), { persistent: false }, (_event, name) => {
        if (name && name !== basename(file)) return;
        for (const listener of this.#listeners) listener("changed");
      });
      this.#watchers.set(file, watcher);
      watcher.on("error", () => {
        watcher.close();
        this.#watchers.delete(file);
      });
    } catch {
      // 目录尚未创建时，由下一次显式刷新重新绑定。
    }
  }

  #stopWatching() {
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
  }

  dispose() {
    this.#disposed = true;
    this.#stopWatching();
    this.#listeners.clear();
  }
}

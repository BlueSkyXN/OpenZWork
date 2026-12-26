import { createHash } from "node:crypto";
import { withFileLock } from "@zcode/shared/node";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ApiKeyAccessConfig,
  EnterpriseCredentialStaleError,
  ProviderApiConfig,
  ProviderConfig,
  type EnterpriseProviderLayer,
  type EnterpriseProviderRegistration,
} from "@zcode/provider";
import {
  enterpriseCurrentPath,
  enterpriseProviderCredentialKey,
  readEnterpriseResources,
  watchSnapshot,
  type EnterpriseResources,
} from "@zcode/shared/enterprise-node";
import type { EnterpriseProvider } from "@zcode/shared/enterprise-protocol";

type CredentialState = { configured: boolean; revision?: string };

interface ReadonlyCredentialStore {
  /** 受管 CLI 启动时 Host 解密桥尚未就绪，只确认密文条目存在。 */
  readonly deferredCredentialFile?: string;
  inspectMany?: never;
  updateMany?: never;
}

interface VersionedCredentialStore {
  readonly deferredCredentialFile?: never;
  /** 本机 Host 对同一份记录逐项判定可用性，返回仅供原实例写入时复核的标记。 */
  inspectMany(keys: readonly string[]): Promise<Record<string, Required<CredentialState>>>;
  updateMany(
    changes: Readonly<Record<string, string | null>>,
    options: { assertCurrent: () => void; expectedRevisions: Readonly<Record<string, string>> },
  ): Promise<boolean>;
}

export type EnterpriseProviderCredentials = (ReadonlyCredentialStore | VersionedCredentialStore) & {
  loadMany(keys: readonly string[]): Promise<Record<string, string | null>>;
};

export class EnterpriseProviderSource {
  readonly #listeners = new Set<(reason: string) => void>();
  #stopSnapshot?: () => void;
  #stopCredentials?: () => void;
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
    // 独立 TUI 没有 Host 广播。首次接入和重连也要收到通知，所以先监听再读取，退出时保留发布点。
    this.#stopSnapshot ??= this.#watch(enterpriseCurrentPath(this.root));
    const current = await readEnterpriseResources(this.root);
    if (!current) {
      this.#stopWatchingCredentials();
      return undefined;
    }
    const active = current.providers.filter((provider) => provider.enabled !== false);
    const keys = active
      .filter((item) => item.credentialMode !== "none")
      .map((item) => enterpriseProviderCredentialKey(current, item));
    const states = await this.#credentialStates(keys);
    const bindings: Array<[string, boolean, string | undefined]> = [];
    const entries = new Map<string, EnterpriseProviderRegistration>();
    const credentials = this.credentials;
    for (const item of active) {
      const providerId = "enterprise:" + current.id + ":" + item.id;
      const key = enterpriseProviderCredentialKey(current, item);
      const credentialMode = item.credentialMode ?? "user-provided";
      const credentialConfigured = credentialMode === "none" || Boolean(states[key]?.configured);
      const revision = states[key]?.revision;
      // 未填 Key 时也要区分撤回后重新发布的绑定，避免注册表复用旧句柄。
      bindings.push([key, credentialConfigured, revision]);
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
        ...(credentialMode === "user-provided" && revision && credentials.updateMany
          ? {
              setCredential: async (value: string | null, assertCurrent: () => void) => {
                if (value !== null && (typeof value !== "string" || !/^[!-~]+$/.test(value.trim())))
                  throw new Error("请填写有效的 API Key");
                // 同步服务退出时先撤回发布点再清理凭据。同一把锁阻止迟到写入留下已退出连接的 Key。
                await withFileLock(enterpriseCurrentPath(this.root), async () => {
                  assertCurrent();
                  if (!(await this.#match(current, item)))
                    throw new EnterpriseCredentialStaleError();
                  const saved = await credentials
                    .updateMany(
                      { [key]: value?.trim() ?? null },
                      { assertCurrent, expectedRevisions: { [key]: revision } },
                    )
                    .catch((error) => {
                      // 锁内 assertCurrent 也会发现过期，不能将它改报为凭据库故障。
                      if (error instanceof EnterpriseCredentialStaleError) throw error;
                      throw new Error("企业模型凭据保存失败");
                    });
                  if (!saved) throw new EnterpriseCredentialStaleError();
                });
              },
            }
          : {}),
      };
      entries.set(providerId, registration);
    }
    const revision = createHash("sha256")
      .update(JSON.stringify([current.connectionId, current.id, current.url, active, bindings]))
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

  async #credentialStates(keys: string[]): Promise<Record<string, CredentialState>> {
    if (!keys.length) {
      this.#stopWatchingCredentials();
      return {};
    }
    const file = this.credentials.deferredCredentialFile;
    this.#stopCredentials ??= this.#watch(file ?? join(this.root, "credentials.json"));
    try {
      if (!file && this.credentials.inspectMany) return await this.credentials.inspectMany(keys);
      // 受管 Worker 的桥可能还未启动，只有真正发送请求时才允许解密。
      const record: Record<string, unknown> = file
        ? JSON.parse(await readFile(file, "utf8"))
        : await this.credentials.loadMany(keys).catch(async () => {
            // 独立 CLI 的批量读取也可能因一条坏记录失败，按项重读以保留其余模型。
            if (keys.length === 1) return {};
            return Object.fromEntries(
              await Promise.all(
                keys.map(async (key) => {
                  const value = await this.credentials.loadMany([key]).then(
                    (items) => items[key],
                    () => null,
                  );
                  return [key, value] as const;
                }),
              ),
            );
          });
      return Object.fromEntries(
        keys.map((key) => [
          key,
          { configured: typeof record[key] === "string" && Boolean(record[key].trim()) },
        ]),
      );
    } catch {
      // 整库不可读时没有可用于写入的版本，个人目录继续可用。
      return {};
    }
  }

  #watch(file: string) {
    if (this.#disposed || !this.watchEnabled) return;
    return watchSnapshot(file, () => {
      for (const listener of this.#listeners) listener("changed");
    });
  }

  #stopWatchingCredentials() {
    this.#stopCredentials?.();
    this.#stopCredentials = undefined;
  }

  dispose() {
    this.#disposed = true;
    this.#stopSnapshot?.();
    this.#stopWatchingCredentials();
    this.#listeners.clear();
  }
}

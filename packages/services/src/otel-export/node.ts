import { randomUUID } from "node:crypto";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";
import {
  otelDeliveryEndpoint,
  otelEditSchema,
  sameOtelTarget,
  type OtelEdit,
  type OtelState,
} from "@zcode/shared/otel-export";
import {
  otelFile,
  otelCredentialKey,
  postOtlp,
  readOtelSnapshot,
  readOtelToken,
  type OtelSnapshot,
} from "@zcode/shared/otel-export/node";
import type { LocalCredentialService } from "#src/credential/credentialService.js";
import type { IOtelExportService } from "./contract.js";

class SettingsError extends Error {
  constructor(reason: "conflict" | "invalid" | "storage" | "credentials") {
    super("otel." + reason);
  }
}

function publicState({ config, revision, hasToken }: OtelSnapshot): OtelState {
  return { config, revision, hasToken };
}

export function createOtelExportService(options: {
  root: string;
  credentials: Pick<LocalCredentialService, "loadMany" | "updateMany">;
  fetch: typeof globalThis.fetch;
}): IOtelExportService {
  const { root, credentials } = options;
  const file = otelFile(root);
  const read = () =>
    readOtelSnapshot(root).catch(() => {
      throw new SettingsError("storage");
    });
  const load = async (key: string) => (await credentials.loadMany([key]))[key] ?? null;
  const forget = async (id: string) => {
    await credentials.updateMany({ [otelCredentialKey(id)]: null });
  };
  async function prepare(input: OtelEdit) {
    const parsed = otelEditSchema.safeParse(input);
    if (!parsed.success) throw new SettingsError("invalid");
    const old = await read();
    const { config, revision, token } = parsed.data;
    if (old.revision !== revision) throw new SettingsError("conflict");
    const keep = token === undefined && sameOtelTarget(config, old.config);
    if (config.langfuse && config.enabled && !token && !(keep && old.hasToken))
      throw new SettingsError("credentials");
    return { old, config, token, keep };
  }
  return {
    async getState() {
      return publicState(await read());
    },
    async save(edit) {
      try {
        return await withFileLock(file, async () => {
          const { old, config, token, keep } = await prepare(edit);
          const credentialId = token ? randomUUID() : keep ? old.credentialId : undefined;
          if (token && credentialId) {
            try {
              const ok = await credentials.updateMany({
                [otelCredentialKey(credentialId)]: JSON.stringify({
                  endpoint: config.endpoint,
                  langfuse: config.langfuse,
                  token,
                }),
              });
              if (!ok) throw new SettingsError("credentials");
            } catch {
              throw new SettingsError("credentials");
            }
          }
          try {
            // 关闭再开启可能得到与原来完全相同的配置，旧窗口和旧批次仍应失效。
            await atomicWritePrivateTextFile(
              file,
              JSON.stringify({ ...config, credentialId, generation: randomUUID() }, null, 2) + "\n",
            );
          } catch {
            if (token && credentialId) await forget(credentialId).catch(() => {});
            throw new SettingsError("storage");
          }
          // 旧引用已失效，清理失败不能把已生效的一次保存伪装成未提交。
          if (old.credentialId && old.credentialId !== credentialId)
            await forget(old.credentialId).catch(() => {});
          return publicState(await read());
        });
      } catch (error) {
        throw error instanceof SettingsError ? error : new SettingsError("storage");
      }
    },
    async testConnection(edit) {
      const { old, config, token, keep } = await prepare(edit);
      if (!otelDeliveryEndpoint(config)) throw new SettingsError("invalid");
      const secret = keep
        ? await readOtelToken(old, load).catch(() => {
            throw new SettingsError("credentials");
          })
        : (token ?? undefined);
      if (config.langfuse && !secret) throw new SettingsError("credentials");
      if (keep && (await read()).revision !== old.revision) throw new SettingsError("conflict");
      return Promise.all(
        config.signals.map(async (signal) => {
          const { result, status } = await postOtlp({
            fetch: options.fetch,
            config,
            token: secret,
            signal,
            body: "{}",
          });
          return { signal, result, ...(status !== undefined ? { status } : {}) };
        }),
      );
    },
  };
}

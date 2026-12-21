import { randomUUID } from "node:crypto";
import {
  isCredentialDecryptError,
  isCredentialSourceMismatch,
  type BotConfig,
  type BotsConfigFile,
} from "@zcode/shared";
import type { BotsRepo } from "./repo.js";

export interface BotCredentialKeyMigrationBot {
  id: string;
  credentialRef?: string;
  webhookSecretRef?: string;
}

export interface BotCredentialKeyMigrationConfig<Bot extends BotCredentialKeyMigrationBot> {
  bots: Bot[];
}

// OpenZWork(OZ-C005)：导入的旧配置可能共用一个键。两类凭据必须一起检查。
export function referencesBotCredential(
  config: BotCredentialKeyMigrationConfig<BotCredentialKeyMigrationBot>,
  key: string,
): boolean {
  return config.bots.some((bot) => bot.credentialRef === key || bot.webhookSecretRef === key);
}

// 同一个旧键可能由最后一位使用它的其他 Bot 异步清理，不能仅凭当前无引用就复用。
export function newBotCredentialKey(base: string): string {
  return `${base}:${randomUUID()}`;
}

export interface BotCredentialKeyStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** 轮询启动按单个渠道处理不可读 token；该渠道沿用缺少凭据的错误，其他机器人的刷新继续。 */
export async function loadBotRuntimeCredential(
  store: Pick<BotCredentialKeyStore, "load">,
  key: string,
) {
  try {
    return await store.load(key);
  } catch (error) {
    if (!isCredentialDecryptError(error) && !isCredentialSourceMismatch(error)) throw error;
    return null;
  }
}

interface MigrationOptions {
  credentialStore: BotCredentialKeyStore;
  resolveCredentialValue?(key: string, value: string): Promise<string> | string;
  buildCredentialKey(botId: string): string;
  buildWebhookSecretKey(botId: string): string;
  warn(message: string, error?: unknown): void;
}

// OpenZWork(OZ-C005)：旧引用只在能读取它的 Host 上迁移。启动时读到的配置可能已被
// 另一窗口修改，只用它找到候选 ID，不能在复制凭据后整份写回。
export async function migrateStoredBotCredentialKeys(
  repo: BotsRepo,
  config: BotsConfigFile,
  epoch: string,
  options: MigrationOptions,
): Promise<boolean> {
  let changed = false;
  for (const { id, credentialRef, webhookSecretRef } of config.bots) {
    if (credentialRef !== `bot:${id}:credential` && webhookSecretRef !== `bot:${id}:webhook-secret`)
      continue;
    await repo.withBotMutation(id, async () => {
      const source = (await repo.readConfig()).bots.find((item) => item.id === id);
      if (!source) return;
      const prepared: string[] = [];
      const prepare = (base: string) => {
        const key = newBotCredentialKey(base);
        prepared.push(key);
        return key;
      };
      const result = await migrateBotCredentialKeys<BotConfig, BotsConfigFile>({
        ...options,
        buildCredentialKey: (id) => prepare(options.buildCredentialKey(id)),
        buildWebhookSecretKey: (id) => prepare(options.buildWebhookSecretKey(id)),
        config: { version: 3, bots: [source] },
        async writeConfig({ bots: [migrated] }) {
          const { saved } = await repo.updateConfig((current) => {
            const target = current.bots.find((item) => item.id === id);
            // 绑定和整份导入也会写配置，提交时仍须核对引用。失败时保留旧键供重试。
            if (
              !target ||
              !migrated ||
              target.provider !== source.provider ||
              target.credentialRef !== source.credentialRef ||
              target.webhookSecretRef !== source.webhookSecretRef
            )
              throw new Error("Bot settings changed. Refresh bot settings and try again.");
            return {
              ...current,
              bots: current.bots.map((item) =>
                item === target
                  ? {
                      ...item,
                      credentialRef: migrated.credentialRef,
                      webhookSecretRef: migrated.webhookSecretRef,
                    }
                  : item,
              ),
            };
          }, epoch);
          prepared.length = 0;
          return saved;
        },
      }).catch(async (error: unknown) => {
        // 复制第二把密钥或提交配置失败时，只撤销本次尚未发布的副本。
        for (const key of prepared)
          await options.credentialStore
            .delete(key)
            .catch((cause) => options.warn("Bot migration cleanup failed", cause));
        throw error;
      });
      changed ||= result.changed;
    });
  }
  return changed;
}

// 本地 v3 bot-config 只在首次读取时导入；secret refs 随配置迁移，绝不联网获取或上报。
/** Copy legacy Bot keys before persisting references; delete old keys only after config commit. */
export async function migrateBotCredentialKeys<
  Bot extends BotCredentialKeyMigrationBot,
  Config extends BotCredentialKeyMigrationConfig<Bot>,
>(
  params: MigrationOptions & {
    config: Config;
    writeConfig(config: Config): Promise<Config>;
  },
): Promise<{ config: Config; changed: boolean }> {
  let changed = false;
  const obsoleteCredentialKeys: string[] = [];
  const bots: Bot[] = [];

  for (const bot of params.config.bots) {
    let nextBot = bot;
    for (const entry of [
      {
        field: "credentialRef" as const,
        suffix: "credential",
        buildKey: params.buildCredentialKey,
      },
      {
        field: "webhookSecretRef" as const,
        suffix: "webhook-secret",
        buildKey: params.buildWebhookSecretKey,
      },
    ]) {
      const legacyKey = `bot:${bot.id}:${entry.suffix}`;
      if (nextBot[entry.field] !== legacyKey) continue;
      // OZ-C005：真实凭据服务在 load 内解密。单条坏密文保留原引用，库级故障继续交给调用方重试。
      let storedValue: string | null;
      try {
        storedValue = await params.credentialStore.load(legacyKey);
      } catch (error) {
        if (!isCredentialDecryptError(error) && !isCredentialSourceMismatch(error)) throw error;
        params.warn(
          `legacy Bot credential decrypt failed key=${legacyKey}; retaining reference`,
          error,
        );
        continue;
      }
      if (storedValue === null) {
        params.warn(`legacy Bot credential missing key=${legacyKey}; retaining reference`);
        continue;
      }
      const nextKey = entry.buildKey(bot.id);
      let value = storedValue;
      if (params.resolveCredentialValue) {
        try {
          value = await params.resolveCredentialValue(legacyKey, storedValue);
        } catch (error) {
          params.warn(
            `legacy Bot credential decrypt failed key=${legacyKey}; retaining reference`,
            error,
          );
          continue;
        }
      }
      await params.credentialStore.save(nextKey, value);
      nextBot = { ...nextBot, [entry.field]: nextKey };
      obsoleteCredentialKeys.push(legacyKey);
      changed = true;
    }
    bots.push(nextBot);
  }

  if (!changed) return { config: params.config, changed: false };

  // 配置引用先原子提交后再删旧 key，避免升级中断后新旧两边都不可用。
  const config = await params.writeConfig({ ...params.config, bots } as Config);
  for (const oldKey of obsoleteCredentialKeys) {
    if (referencesBotCredential(config, oldKey)) continue;
    try {
      await params.credentialStore.delete(oldKey);
    } catch (error) {
      // 旧 key 清理失败不回滚已提交的新引用；下次启动不再依赖该旧 key。
      params.warn(`legacy Bot credential cleanup failed key=${oldKey}`, error);
    }
  }
  return { config, changed: true };
}

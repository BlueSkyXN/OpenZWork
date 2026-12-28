import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { ZodError } from "zod";
import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@zcode/shared/node";
import type { BotStorageIssue } from "#src/bots/bots.js";
import {
  botsConfigFileSchema,
  botsStateFileSchema,
  type BotConfig,
  type BotsConfigFile,
  type BotsStateFile,
  type BotContextState,
} from "@zcode/shared";
import { getAppConfigDir } from "#src/paths.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  BOTS_CONFIG_FILE,
  BOTS_LEGACY_CONFIG_FILE,
  BOTS_LEGACY_STATE_FILE,
  BOTS_V2_STATE_FILE,
  BOTS_STATE_FILE,
  createDefaultBotsConfig,
} from "./config.js";
import { importLegacyBotConfig, importLegacyBotState } from "./storageMigration.js";
import { isWorkspaceAllowed, normalizeAllowedWorkspaces } from "./workspaceHelpers.js";

// OW-P060：改名和调整工作区顺序时，已签发的绑定码仍然有效。
function bindCodeScope(bot: BotConfig): string {
  return JSON.stringify([
    bot.enabled,
    bot.provider,
    bot.feishuAppId,
    bot.credentialRef,
    bot.providerUserId,
    normalizeAllowedWorkspaces(bot.allowedWorkspaces).sort(),
  ]);
}

const log = createServiceLogger("bots.storage");
const storageFiles = {
  config: [BOTS_CONFIG_FILE, BOTS_LEGACY_CONFIG_FILE],
  state: [BOTS_STATE_FILE, BOTS_V2_STATE_FILE, BOTS_LEGACY_STATE_FILE],
};

class BotStorageCorruptionError extends Error {
  constructor(readonly issue: BotStorageIssue) {
    super(`Invalid Bot data file "${issue.filename}". Back up and restore it in Bot settings.`);
  }
}

function fingerprint(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseStorage(kind: BotStorageIssue["kind"], filename: string, value: unknown) {
  if (kind === "config") {
    return botsConfigFileSchema.parse(
      filename === BOTS_CONFIG_FILE ? value : importLegacyBotConfig(value),
    );
  }
  return botsStateFileSchema.parse(
    filename === BOTS_STATE_FILE ? value : importLegacyBotState(value),
  );
}

async function readOptionalJson<T>(
  path: string,
  parse: (value: unknown) => T,
): Promise<T | undefined> {
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parse(JSON.parse(raw.toString("utf8")));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof ZodError)) throw error;
    // 原因：直接透传 JSON 错误既不指出损坏文件，又可能把凭据片段带进日志和提示。
    // 只记录文件元数据和调用帧；保留原文件，不清空绑定或回退到旧版数据。
    const filename = basename(path);
    log.error(undefined, "Invalid Bot JSON file", {
      filename,
      sizeBytes: raw.byteLength,
      errorName: error instanceof Error ? error.name : "UnknownError",
      stack:
        error instanceof Error
          ? error.stack
              ?.split("\n")
              .filter((line) => /^\s+at /.test(line))
              .join("\n")
          : undefined,
    });
    throw new BotStorageCorruptionError({
      kind: storageFiles.config.includes(filename) ? "config" : "state",
      filename,
      fingerprint: fingerprint(raw),
    });
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await atomicWritePrivateTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export class BotsRepo {
  private readonly configDir = getAppConfigDir();
  private readonly configPath = join(this.configDir, BOTS_CONFIG_FILE);

  // OW-P076：同一 Bot 的单次保存或清理跨越多个文件，
  // 用独立的跨 Host 锁保护该 Bot，不占用其他 Bot 读写配置的锁。
  withBotMutation<T>(botId: string, operation: () => Promise<T>, beforeAcquire?: () => void): Promise<T> {
    const id = createHash("sha256").update(botId).digest("hex");
    // OW-P112：同账号可能排在渠道名称查询后面，创建目录前也要复核保存代次。
    return withFileLock(`${this.configPath}.${id}`, operation, { beforeAcquire });
  }

  async readConfig(): Promise<BotsConfigFile> {
    return withFileLock(this.configPath, () => this.readConfigLocked());
  }

  private async readConfigLocked(): Promise<BotsConfigFile> {
    const current = await readOptionalJson(this.configPath, botsConfigFileSchema.parse);
    // 回滚兼容：v3 已存在就只认 v3；损坏时暴露错误，绝不能恢复旧 Bot 或覆盖用户新修改。
    if (current !== undefined) return current;
    const legacy = await readOptionalJson(
      join(this.configDir, BOTS_LEGACY_CONFIG_FILE),
      (value) => botsConfigFileSchema.parse(importLegacyBotConfig(value)),
    );
    const config = legacy ?? createDefaultBotsConfig();
    await writeJson(this.configPath, config);
    return config;
  }

  private bindGenerationPath(botId: string): string {
    const name = createHash("sha256").update(botId).digest("hex");
    return join(this.configDir, "bot-bind-generations", name);
  }

  // OW-P076：进程内代次无法感知另一窗口恢复。旧目录在首次恢复前没有代次文件。
  async recoveryGeneration(): Promise<string> {
    return readFile(`${this.configPath}.recovery-generation`, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
  }

  async writeConfig(config: BotsConfigFile, generation?: string): Promise<BotsConfigFile> {
    return (await this.updateConfig(() => config, generation)).saved;
  }

  // OW-P076：锁内读改写，返回同一次提交的前后配置供 Host 判断哪些上下文需要失效。
  async updateConfig(update: (current: BotsConfigFile) => BotsConfigFile, generation?: string, revokeBindCodeFor?: string) {
    return withFileLock(this.configPath, async () => {
      if (generation !== undefined && generation !== await this.recoveryGeneration())
        throw new Error("Bot storage changed during recovery. Refresh bot settings and try again.");
      const previous = await this.readConfigLocked();
      const parsed = botsConfigFileSchema.parse(update(previous));
      // OW-P110：即使两个窗口之间漏看了停用通知，也能识别重新启用前的旧批次。
      // 表单和整份保存都不能覆盖仓内代次；保留停用时的连接身份以便清理菜单。
      for (const next of parsed.bots) {
        const prior = previous.bots.find((item) => item.id === next.id);
        if (prior && !prior.enabled && next.enabled) next.inboundGeneration = randomUUID();
        else if (prior?.inboundGeneration) next.inboundGeneration = prior.inboundGeneration;
        else delete next.inboundGeneration;
      }
      const nextById = new Map(parsed.bots.map((bot) => [bot.id, bot]));
      for (const bot of previous.bots) {
        const next = nextById.get(bot.id);
        // OW-P110：原值重存沿用队列引用，但显式保存凭据仍须在配置锁内撤销已签发的旧码。
        if (!next || bot.id === revokeBindCodeFor || bindCodeScope(next) !== bindCodeScope(bot)) {
          // OW-P060：先撤销再保存。即使另一窗口稍后恢复原设置，旧授权也不能复活。
          await rm(this.bindGenerationPath(bot.id), { force: true });
        }
      }
      await writeJson(this.configPath, parsed);
      return { previous, saved: parsed };
    });
  }

  async prepareBindCode(botId: string, requestedWorkspaces?: string[]) {
    return withFileLock(this.configPath, async () => {
      const bot = (await this.readConfigLocked()).bots.find((item) => item.id === botId);
      if (!bot) throw new Error(`Bot not found: ${botId}`);
      if (!bot.enabled) throw new Error("Enable the bot before generating a binding code.");
      const current = normalizeAllowedWorkspaces(bot.allowedWorkspaces);
      const allowedWorkspaces = normalizeAllowedWorkspaces(requestedWorkspaces ?? current);
      if (!allowedWorkspaces.every((id) => isWorkspaceAllowed(id, current))) {
        throw new Error("Workspace access changed. Refresh bot settings and generate a new binding code.");
      }
      const path = this.bindGenerationPath(botId);
      const stored = await readOptionalJson(path, (value) => value);
      const generation = typeof stored === "string" ? stored : randomUUID();
      if (stored !== generation) await writeJson(path, generation);
      return { allowedWorkspaces, generation, scope: bindCodeScope(bot) };
    });
  }

  // OW-P112：签发激活和聊天确认都在配置锁内核验，避免异步检查租约时授权被撤销再恢复。
  async withCurrentBinding<T>(
    botId: string,
    authority: { generation: string; scope: string },
    use: (current: BotsConfigFile, bot: BotConfig) => T | Promise<T>,
  ) {
    return withFileLock(this.configPath, async () => {
      const previous = await this.readConfigLocked();
      const bot = previous.bots.find((item) => item.id === botId);
      if (!bot?.enabled || bindCodeScope(bot) !== authority.scope) return;
      const path = this.bindGenerationPath(botId);
      if ((await readOptionalJson(path, (value) => value)) !== authority.generation) return;
      return use(previous, bot);
    });
  }

  async commitBinding(
    botId: string,
    authority: { generation: string; scope: string },
    bind: (current: BotsConfigFile, bot: BotConfig) => BotConfig | undefined,
  ) {
    return this.withCurrentBinding(botId, authority, async (previous, bot) => {
      const bound = bind(previous, bot);
      if (!bound) return;
      const saved = botsConfigFileSchema.parse({
        ...previous,
        bots: previous.bots.map((item) => item.id === botId ? bound : item),
      });
      // OW-P060：复核、消耗授权和写入必须共用配置锁，避免其他 Host 的新权限被旧快照覆盖。
      await rm(this.bindGenerationPath(botId));
      await writeJson(this.configPath, saved);
      return { previous, saved, bound };
    });
  }

  async readState(): Promise<BotsStateFile> {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, () => this.readStateUnlocked(path));
  }

  private async readStateUnlocked(path: string): Promise<BotsStateFile> {
    const current = await readOptionalJson(path, botsStateFileSchema.parse);
    if (current !== undefined) return current;
    const parseLegacy = (value: unknown) => botsStateFileSchema.parse(importLegacyBotState(value));
    const v2 = await readOptionalJson(join(this.configDir, BOTS_V2_STATE_FILE), parseLegacy);
    const legacy =
      v2 === undefined
        ? await readOptionalJson(join(this.configDir, BOTS_LEGACY_STATE_FILE), parseLegacy)
        : v2;
    const state: BotsStateFile = legacy ?? { version: 3, bots: {} };
    // 在同一文件锁内固定迁移结果；后续登录/套餐变化不再重新解释旧身份。
    await writeJson(path, state);
    return state;
  }

  async getStorageIssues(): Promise<BotStorageIssue[]> {
    const results = await Promise.allSettled([this.readConfig(), this.readState()]);
    return results.flatMap((result) => {
      if (result.status === "fulfilled") return [];
      if (result.reason instanceof BotStorageCorruptionError) return [result.reason.issue];
      // 权限、磁盘和其他 IO 错误不能当作数据损坏而提供重建入口。
      throw result.reason;
    });
  }

  async recoverStorage(issues: BotStorageIssue[]): Promise<void> {
    if (
      !Array.isArray(issues) ||
      issues.length === 0 ||
      issues.length > 2 ||
      issues.some(
        (issue) =>
          !issue ||
          (issue.kind !== "config" && issue.kind !== "state") ||
          typeof issue.filename !== "string" ||
          typeof issue.fingerprint !== "string",
      ) ||
      new Set(issues.map((issue) => issue.kind)).size !== issues.length
    )
      throw new Error("Invalid Bot recovery request.");
    // 原因：确认框可能持有旧快照。固定锁顺序，并在锁内核对当前权威文件，不能覆盖后来保存的数据。
    await withFileLock(join(this.configDir, BOTS_CONFIG_FILE), () =>
      withFileLock(join(this.configDir, BOTS_STATE_FILE), async () => {
        for (const expected of issues) {
          const filenames = storageFiles[expected.kind];
          let actual: BotStorageIssue | undefined;
          if (!filenames) throw new Error("Invalid Bot recovery request.");
          for (const filename of filenames) {
            try {
              const value = await readOptionalJson(join(this.configDir, filename), (value) =>
                parseStorage(expected.kind, filename, value),
              );
              if (value !== undefined) break;
            } catch (error) {
              if (!(error instanceof BotStorageCorruptionError)) throw error;
              actual = error.issue;
              break;
            }
          }
          if (
            !actual ||
            actual.filename !== expected.filename ||
            actual.fingerprint !== expected.fingerprint
          ) {
            throw new Error("Bot data changed. Reload Bot settings before restoring.");
          }
        }
        // 所有原件都备份并核验成功后才重建；不删除密钥，也不回读可能过时的旧版身份。
        for (const issue of issues) {
          const backup = await backupCorruptFile(join(this.configDir, issue.filename));
          if (fingerprint(await readFile(backup)) !== issue.fingerprint) {
            throw new Error("Bot backup verification failed. Original data was kept.");
          }
        }
        // OW-P076：备份核验通过后先使所有 Host 的旧请求失效，再重建配置或状态。
        await atomicWritePrivateTextFile(`${this.configPath}.recovery-generation`, randomUUID());
        for (const issue of issues) {
          await writeJson(
            join(this.configDir, storageFiles[issue.kind][0]!),
            issue.kind === "config" ? createDefaultBotsConfig() : { version: 3, bots: {} },
          );
          log.info(undefined, "Restored Bot storage after confirmed backup", {
            filename: issue.filename,
          });
        }
      }),
    );
  }

  // OW-P076：配置提交后的失效操作不能回写预检时的整份状态。恢复也持有状态锁，
  // 在这里复核代次并更新当前内容，避免旧清理影响恢复后新建的上下文。
  async updateState(update: (current: BotsStateFile) => boolean, generation?: string) {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, async () => {
      if (generation !== undefined && generation !== await this.recoveryGeneration()) return;
      const state = await this.readStateUnlocked(path);
      if (!update(state)) return;
      const parsed = botsStateFileSchema.parse(state);
      await writeJson(path, parsed);
      return parsed;
    });
  }

  /** 锁覆盖完整读改写，避免两个 Bot 或 provider cursor 覆盖其他 context。 */
  async updateContext(
    botId: string,
    update: (current: BotContextState | undefined) => BotContextState | undefined,
    generation?: string,
  ): Promise<BotContextState | undefined> {
    const saved = await this.updateState((state) => {
      const next = update(state.bots[botId]);
      if (next) state.bots[botId] = next;
      else delete state.bots[botId];
      return true;
    }, generation);
    return saved?.bots[botId];
  }

  async writeState(state: BotsStateFile): Promise<BotsStateFile> {
    const parsed = botsStateFileSchema.parse(state);
    const path = join(this.configDir, BOTS_STATE_FILE);
    await withFileLock(path, () => writeJson(path, parsed));
    return parsed;
  }
}

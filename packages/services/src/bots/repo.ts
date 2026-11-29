import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";
import {
  botsConfigFileSchema,
  botsStateFileSchema,
  type BotConfig,
  type BotsConfigFile,
  type BotsStateFile,
  type BotContextState,
} from "@zcode/shared";
import { getAppConfigDir } from "../paths.js";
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

async function readOptionalJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await atomicWritePrivateTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export class BotsRepo {
  private readonly configDir = getAppConfigDir();
  private readonly configPath = join(this.configDir, BOTS_CONFIG_FILE);

  async readConfig(): Promise<BotsConfigFile> {
    return withFileLock(this.configPath, () => this.readConfigLocked());
  }

  private async readConfigLocked(): Promise<BotsConfigFile> {
    const current = await readOptionalJson(this.configPath);
    // 回滚兼容：v3 已存在就只认 v3；损坏时暴露错误，绝不能恢复旧 Bot 或覆盖用户新修改。
    if (current !== undefined) return botsConfigFileSchema.parse(current);
    const legacy = await readOptionalJson(join(this.configDir, BOTS_LEGACY_CONFIG_FILE));
    const config = botsConfigFileSchema.parse(
      legacy === undefined ? createDefaultBotsConfig() : importLegacyBotConfig(legacy),
    );
    await writeJson(this.configPath, config);
    return config;
  }

  private bindGenerationPath(botId: string): string {
    const name = createHash("sha256").update(botId).digest("hex");
    return join(this.configDir, "bot-bind-generations", name);
  }

  async writeConfig(config: BotsConfigFile): Promise<BotsConfigFile> {
    const parsed = botsConfigFileSchema.parse(config);
    await withFileLock(this.configPath, async () => {
      const previous = await this.readConfigLocked();
      const nextById = new Map(parsed.bots.map((bot) => [bot.id, bot]));
      for (const bot of previous.bots) {
        const next = nextById.get(bot.id);
        if (!next || bindCodeScope(next) !== bindCodeScope(bot)) {
          // OW-P060：先撤销再保存。即使另一窗口稍后恢复原设置，旧授权也不能复活。
          await rm(this.bindGenerationPath(bot.id), { force: true });
        }
      }
      await writeJson(this.configPath, parsed);
    });
    return parsed;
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
      const stored = await readOptionalJson(path);
      const generation = typeof stored === "string" ? stored : randomUUID();
      if (stored !== generation) await writeJson(path, generation);
      return { allowedWorkspaces, generation, scope: bindCodeScope(bot) };
    });
  }

  async commitBinding(
    botId: string,
    authority: { generation: string; scope: string },
    bind: (current: BotsConfigFile, bot: BotConfig) => BotConfig | undefined,
  ) {
    return withFileLock(this.configPath, async () => {
      const previous = await this.readConfigLocked();
      const bot = previous.bots.find((item) => item.id === botId);
      if (!bot?.enabled || bindCodeScope(bot) !== authority.scope) return;
      const path = this.bindGenerationPath(botId);
      if ((await readOptionalJson(path)) !== authority.generation) return;
      const bound = bind(previous, bot);
      if (!bound) return;
      const saved = botsConfigFileSchema.parse({
        ...previous,
        bots: previous.bots.map((item) => item.id === botId ? bound : item),
      });
      // OW-P060：复核、消耗授权和写入必须共用配置锁，避免其他 Host 的新权限被旧快照覆盖。
      await rm(path);
      await writeJson(this.configPath, saved);
      return { previous, saved, bound };
    });
  }

  async readState(): Promise<BotsStateFile> {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, () => this.readStateUnlocked(path));
  }

  private async readStateUnlocked(path: string): Promise<BotsStateFile> {
    const current = await readOptionalJson(path);
    if (current !== undefined) return botsStateFileSchema.parse(current);
    const v2 = await readOptionalJson(join(this.configDir, BOTS_V2_STATE_FILE));
    const legacy =
      v2 === undefined ? await readOptionalJson(join(this.configDir, BOTS_LEGACY_STATE_FILE)) : v2;
    const state = botsStateFileSchema.parse(
      legacy === undefined ? { version: 3, bots: {} } : importLegacyBotState(legacy),
    );
    // 在同一文件锁内固定迁移结果；后续登录/套餐变化不再重新解释旧身份。
    await writeJson(path, state);
    return state;
  }

  /** 锁覆盖完整读改写，避免两个 Bot 或 provider cursor 覆盖其他 context。 */
  async updateContext(
    botId: string,
    update: (current: BotContextState | undefined) => BotContextState | undefined,
  ): Promise<BotContextState | undefined> {
    const path = join(this.configDir, BOTS_STATE_FILE);
    return withFileLock(path, async () => {
      const state = await this.readStateUnlocked(path);
      const next = update(state.bots[botId]);
      if (next) state.bots[botId] = next;
      else delete state.bots[botId];
      const parsed = botsStateFileSchema.parse(state);
      await writeJson(path, parsed);
      return parsed.bots[botId];
    });
  }

  async writeState(state: BotsStateFile): Promise<BotsStateFile> {
    const parsed = botsStateFileSchema.parse(state);
    const path = join(this.configDir, BOTS_STATE_FILE);
    await withFileLock(path, () => writeJson(path, parsed));
    return parsed;
  }
}

import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

import { resolvePluginManifest } from "@zcode/shared/extension-host";
import type { ZCodePluginsListResult } from "@zcode/shared";
import { coversPersistedGrant } from "./grantsStore.js";
import { readPluginManifest } from "./manifestReader.js";

const ZBOT_PLUGIN_ID = "zbot@zcode-plugins-official";

export class ZbotScheduleSkipped extends Error {}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(path);
    throw error;
  }
}

/** 只在本机目标已由 Host 解析后调用。归属来自插件控制文件，工作区路径来自宿主清单。 */
export async function checkZbotScheduleAccess(
  target: { workspacePath: string; targetTaskId?: string },
  dataPath: string,
  hasCurrentGrant: () => Promise<boolean>,
): Promise<void> {
  if (!target.targetTaskId) return;
  const workspace = join(dataPath, "workspace");
  if (relative(workspace, target.workspacePath)) {
    const [expected, actual] = await Promise.all([
      canonical(workspace),
      canonical(target.workspacePath),
    ]);
    if (relative(expected, actual)) return;
  }
  let state: unknown;
  try {
    state = JSON.parse(await readFile(join(dataPath, "state.json"), "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;
  }
  if (
    !state ||
    typeof state !== "object" ||
    !("brainId" in state) ||
    typeof state.brainId !== "string"
  )
    throw new ZbotScheduleSkipped("助理会话归属尚未确认，请在桌面重新打开 Zbot。");
  if (state.brainId !== target.targetTaskId) return;
  if (!(await hasCurrentGrant()))
    throw new ZbotScheduleSkipped("Zbot 已停用或会话写授权已撤销，请在桌面启用并授权。");
}

/** 普通项目无须加载扩展清单。同名项目须再按宿主提供的真实数据目录核对。 */
export async function authorizeZbotSchedule(
  target: { workspacePath: string; targetTaskId?: string },
  defaults: { dataPath: string; grantFile: string },
  inventory: () => Promise<Pick<ZCodePluginsListResult, "plugins">>,
): Promise<void> {
  if (!target.targetTaskId) return;
  const candidate = (path: string) =>
    basename(path) === "workspace" && basename(dirname(path)) === ZBOT_PLUGIN_ID;
  if (
    !candidate(target.workspacePath) &&
    !candidate(await canonical(target.workspacePath)) &&
    relative(
      await canonical(join(defaults.dataPath, "workspace")),
      await canonical(target.workspacePath),
    )
  )
    return;
  const plugin = (await inventory()).plugins.find((item) => item.id === ZBOT_PLUGIN_ID);
  await checkZbotScheduleAccess(target, plugin?.dataPath ?? defaults.dataPath, async () => {
    if (
      !plugin?.enabled ||
      plugin.enabledSource === "workspace" ||
      plugin.packageStatus === "missing"
    )
      return false;
    const { entry } = resolvePluginManifest(
      { pluginId: plugin.id, name: plugin.name, rootPath: plugin.rootPath },
      await readPluginManifest(plugin.rootPath),
    );
    return coversPersistedGrant(defaults.grantFile, entry, "sessions.write");
  });
}

import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
  ZCODE_PLUGIN_HOST_COMMAND,
  type HookConfig,
  type HookEventName,
  type HookMatcherConfig,
} from "@zcode/contracts";
import { isNotFoundError } from "./helpers.js";

export const ZBOT_PLUGIN_ID = `zbot@${ZCODE_OFFICIAL_PLUGIN_MARKETPLACE}`;
const WORKSPACE_HOOK = "${ZCODE_PLUGIN_ROOT}/dist/workspace-hook.js";
type HookEvents = Partial<Record<HookEventName, HookMatcherConfig[]>>;

interface ZbotHookRuntime {
  electron?: string;
  execPath: string;
  isSea: boolean;
}

function currentRuntime(): ZbotHookRuntime {
  return {
    electron: process.versions.electron,
    execPath: process.execPath,
    isSea: !process.versions.electron && process.getBuiltinModule("node:sea")?.isSea() === true,
  };
}

/** Host 在每位助理的专属工作区写入的标记；项目根带这个标记才注册 Zbot 的资料 Hook。 */
export const ZBOT_ASSISTANT_MARKER = join(".zbot", "assistant.json");

async function isAssistantProject(projectRoot: string): Promise<boolean> {
  try {
    // 只认会话的项目根本身；在项目内单独打开的子目录有自己的策略。
    await access(join(await realpath(projectRoot), ZBOT_ASSISTANT_MARKER));
    return true;
  } catch (error) {
    if (isNotFoundError(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

function bindHook(hook: HookConfig, runtime: ZbotHookRuntime): HookConfig {
  if (
    hook.type !== "process" ||
    hook.command !== "node" ||
    hook.args?.length !== 1 ||
    hook.args[0] !== WORKSPACE_HOOK
  )
    return hook;
  return {
    ...hook,
    command: runtime.execPath,
    args: runtime.isSea ? [ZCODE_PLUGIN_HOST_COMMAND, WORKSPACE_HOOK] : [WORKSPACE_HOOK],
    builtinNodeRuntime: runtime.electron && !runtime.isSea ? "electron" : "node",
  };
}

export async function resolveZbotRuntimeHooks(
  pluginId: string,
  projectRoot: string,
  hooks: HookEvents,
  runtime?: ZbotHookRuntime,
): Promise<HookEvents> {
  if (pluginId !== ZBOT_PLUGIN_ID || Object.keys(hooks).length === 0) return hooks;
  if (!(await isAssistantProject(projectRoot))) return {};
  const host = runtime ?? currentRuntime();
  const bound: HookEvents = {};
  for (const event of Object.keys(hooks) as HookEventName[]) {
    const matchers = hooks[event];
    if (matchers?.length) {
      bound[event] = matchers.map((matcher) => ({
        ...matcher,
        hooks: matcher.hooks.map((hook) => bindHook(hook, host)),
      }));
    }
  }
  return bound;
}

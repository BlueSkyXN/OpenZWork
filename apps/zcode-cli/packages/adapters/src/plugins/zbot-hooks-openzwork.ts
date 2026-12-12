import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  ZCODE_OFFICIAL_PLUGIN_MARKETPLACE,
  ZCODE_PLUGIN_HOST_COMMAND,
  type HookConfig,
  type HookEventName,
  type HookMatcherConfig,
} from "@zcode/contracts";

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
    // OZ-F015：Host 下发业务根。普通项目不能仅凭自带的标记取得助理 Hook。
    const storage = process.env.ZCODE_STORAGE_DIR?.trim();
    if (!storage) return false;
    const root = await realpath(projectRoot);
    const id = basename(root);
    if (id !== "core" && !/^companion-[0-9a-f]{32}$/.test(id)) return false;
    if (root !== join(await realpath(storage), "zbot", "assistants", id)) return false;
    if (!(await lstat(join(root, ".zbot"))).isDirectory()) return false;
    const path = join(root, ZBOT_ASSISTANT_MARKER);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return false;
    const marker = JSON.parse(await readFile(path, "utf8"));
    return (
      marker?.assistantId === id &&
      (id === "core"
        ? marker.sessionId === undefined
        : typeof marker.sessionId === "string" && !!marker.sessionId.trim())
    );
  } catch {
    return false;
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

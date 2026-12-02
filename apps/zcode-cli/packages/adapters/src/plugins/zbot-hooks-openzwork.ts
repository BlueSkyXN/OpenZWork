import { join, relative, resolve } from "node:path";
import {
  ZCODE_PLUGIN_HOST_COMMAND,
  type HookConfig,
  type HookEventName,
  type HookMatcherConfig,
} from "@zcode/contracts";

export const ZBOT_PLUGIN_ID = "zbot@zcode-plugins-official";
const ZBOT_NODE_HOOK_PREFIX = 'node "${ZCODE_PLUGIN_ROOT}/';

export interface ZbotHookRuntimeEnv {
  electron?: string;
  execPath: string;
  isSea: boolean;
  platform: NodeJS.Platform;
}

function isSeaRuntime(): boolean {
  const getBuiltinModule = process.getBuiltinModule as
    | ((id: "node:sea") => { isSea(): boolean })
    | undefined;
  try {
    return getBuiltinModule?.("node:sea").isSea() === true;
  } catch {
    return false;
  }
}

function defaultRuntimeEnv(): ZbotHookRuntimeEnv {
  return {
    electron: process.versions.electron,
    execPath: process.execPath,
    isSea: isSeaRuntime(),
    platform: process.platform,
  };
}

function posixSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function bindZbotHook(hook: HookConfig, runtime: ZbotHookRuntimeEnv): HookConfig {
  if (
    hook.type !== "command" ||
    !hook.command.startsWith(ZBOT_NODE_HOOK_PREFIX) ||
    !hook.command.endsWith('"')
  ) {
    return hook;
  }
  const scriptRelativePath = hook.command.slice(ZBOT_NODE_HOOK_PREFIX.length, -1);
  if (!scriptRelativePath || scriptRelativePath.includes("..")) {
    return hook;
  }
  const scriptTarget = `\${ZCODE_PLUGIN_ROOT}/${scriptRelativePath}`;
  if (runtime.isSea || !runtime.electron) {
    return {
      type: "process",
      command: runtime.execPath,
      args: runtime.isSea ? [ZCODE_PLUGIN_HOST_COMMAND, scriptTarget] : [scriptTarget],
      ...(hook.enabled !== undefined ? { enabled: hook.enabled } : {}),
      ...(hook.onError !== undefined ? { onError: hook.onError } : {}),
      ...(hook.plugin !== undefined ? { plugin: hook.plugin } : {}),
      ...(hook.source !== undefined ? { source: hook.source } : {}),
      ...(hook.statusMessage !== undefined ? { statusMessage: hook.statusMessage } : {}),
      ...(hook.timeoutMs !== undefined ? { timeoutMs: hook.timeoutMs } : {}),
    };
  }
  if (runtime.platform === "win32") {
    const winScript = `%ZCODE_PLUGIN_ROOT%\\${scriptRelativePath.replaceAll("/", "\\")}`;
    return {
      ...hook,
      command: `set "ELECTRON_RUN_AS_NODE=1" && "${runtime.execPath}" "${winScript}"`,
    };
  }
  return {
    ...hook,
    command: `ELECTRON_RUN_AS_NODE=1 ${posixSingleQuote(runtime.execPath)} "$ZCODE_PLUGIN_ROOT/${scriptRelativePath}"`,
  };
}

/**
 * Zbot 的指令与联网限制仅作用于助理自身工作区，且直接复用当前 Agent 的内置运行时，
 * 避免在未安装全局 Node 的桌面打包态或单文件发行包中因找不到 `node` 而失效。
 */
export function resolveZbotRuntimeHooks(
  pluginId: string,
  dataPath: string,
  workingDirectory: string,
  hooks: Partial<Record<HookEventName, HookMatcherConfig[]>>,
  runtime: ZbotHookRuntimeEnv = defaultRuntimeEnv(),
): Partial<Record<HookEventName, HookMatcherConfig[]>> {
  if (pluginId !== ZBOT_PLUGIN_ID) {
    return hooks;
  }
  if (relative(join(dataPath, "workspace"), resolve(workingDirectory)) !== "") {
    return {};
  }
  const resolved: Partial<Record<HookEventName, HookMatcherConfig[]>> = {};
  for (const [eventName, matchers] of Object.entries(hooks) as Array<
    [HookEventName, HookMatcherConfig[] | undefined]
  >) {
    if (!matchers?.length) continue;
    resolved[eventName] = matchers.map((matcher) => ({
      ...matcher,
      hooks: matcher.hooks.map((hook) => bindZbotHook(hook, runtime)),
    }));
  }
  return resolved;
}

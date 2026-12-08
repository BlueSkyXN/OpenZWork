import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ZbotHookOutput } from "./contract.js";

/** 每位助理工作区根目录的 soul：它是谁、负责什么、怎么称呼使用者。每轮附加给对话。 */
export const SOUL_FILE = "SOUL.md";
const SOUL_LIMIT = 8000;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** 只认 Host 写入助理标记的项目根；小 bot 的标记带会话 ID，只对它自己的会话生效。 */
async function isAssistantSession(workspaceRoot: string, sessionId: unknown): Promise<boolean> {
  try {
    const marker: unknown = JSON.parse(
      await readFile(join(workspaceRoot, ".zbot", "assistant.json"), "utf8"),
    );
    return (
      record(marker) && !(typeof marker.sessionId === "string" && marker.sessionId !== sessionId)
    );
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export async function soulContext(
  workspaceRoot: string,
  sessionId?: unknown,
): Promise<string | undefined> {
  if (!(await isAssistantSession(workspaceRoot, sessionId))) return undefined;
  try {
    const text = (await readFile(join(workspaceRoot, SOUL_FILE), "utf8")).trim();
    if (!text) return undefined;
    return text.length > SOUL_LIMIT
      ? `${text.slice(0, SOUL_LIMIT)}\n\n（SOUL.md 超过 ${SOUL_LIMIT} 字符，后面的内容没有附加。）`
      : text;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/**
 * 助理按使用者的话修改自己的 SOUL.md 时免审批：只放行 Write、Edit 写入本助理工作区根目录的
 * SOUL.md。目标是符号链接时不放行，避免借链接写到工作区外。其他写入不作判断，照常走权限流程。
 * 修复原因：Write、Edit 把相对路径解析到会话当前目录（path-policy 的 workingDirectory），这里原来
 * 按项目根解析；当前目录在子目录时，`SOUL.md` 实际写到子目录却被当成根目录文件放行。现在与工具
 * 一样按 Hook 事件的 cwd 解析，缺省时才用项目根。
 */
export async function soulWriteAllowed(
  workspaceRoot: string,
  sessionId: unknown,
  toolName: unknown,
  toolInput: unknown,
  cwd?: unknown,
): Promise<boolean> {
  if (toolName !== "Write" && toolName !== "Edit") return false;
  const path = record(toolInput) ? toolInput.file_path : undefined;
  if (typeof path !== "string" || !path) return false;
  const target = resolve(typeof cwd === "string" && cwd ? cwd : workspaceRoot, path);
  if (basename(target) !== SOUL_FILE) return false;
  if (!(await isAssistantSession(workspaceRoot, sessionId))) return false;
  try {
    if ((await realpath(dirname(target))) !== (await realpath(workspaceRoot))) return false;
  } catch {
    return false;
  }
  try {
    return !(await lstat(target)).isSymbolicLink();
  } catch (error) {
    // 文件还不存在时允许新建。
    return missing(error);
  }
}

export async function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const event: unknown = JSON.parse(input);
  if (!record(event)) throw new Error("无效的 Hook 事件");
  const root = event.workspace_root ?? event.cwd;
  if (typeof root !== "string" || !root) throw new Error("缺少 Hook 的项目根目录");
  const sessionId = event.session_id ?? event.sessionId;
  let output: ZbotHookOutput | undefined;
  if (event.hook_event_name === "UserPromptSubmit") {
    const additionalContext = await soulContext(root, sessionId);
    if (additionalContext)
      output = { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } };
  } else if (event.hook_event_name === "PreToolUse") {
    if (await soulWriteAllowed(root, sessionId, event.tool_name, event.tool_input, event.cwd))
      output = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "助理修改自己的 SOUL.md",
        },
      };
  }
  if (output) process.stdout.write(JSON.stringify(output));
}

// Node 22.16 尚无 import.meta.main。按真实入口区分直接启动与插件宿主的 import，避免读两次 stdin。
const entry = process.argv[1];
const isMain =
  import.meta.main ?? (entry && pathToFileURL(await realpath(entry)).href === import.meta.url);
if (isMain) await main();

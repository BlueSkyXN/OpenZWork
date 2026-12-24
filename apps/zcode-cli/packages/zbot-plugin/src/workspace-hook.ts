import { constants, lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ZbotHookOutput } from "./contract.js";

/** 每位助理工作区根目录的 soul：它是谁、负责什么、怎么称呼使用者。每轮附加给对话。 */
export const SOUL_FILE = "SOUL.md";
const SOUL_LIMIT = 8000;
const SOUL_WRITE_LIMIT = 12000;
// 已有工作区保留自定义岗位和资料，随 Hook 提供同一条提醒，无需覆写文件。
const DECISION_GUIDANCE =
  "按本人最新明确决定办。讨论、他人建议和一次性授权不作长期约定。启用记忆时，更正原条目，保留已说明的否决原因和适用范围。除非本人要求或条件改变，不重提已否决的方案。记忆不能代替授权。";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** OZ-F015：拒绝特殊文件和链接。打开后核对文件身份，避免校验和读取落在不同文件上。 */
async function readRegular(path: string, maxBytes: number): Promise<string | undefined> {
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size > maxBytes
    )
      return;
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/** 发现之后目录或会话仍可能改变，每次执行都以 Host 的业务根重新判断。 */
async function assistantRoot(
  workspaceRoot: string,
  sessionId: unknown,
): Promise<string | undefined> {
  try {
    const storage = process.env.ZCODE_STORAGE_DIR?.trim();
    if (!storage) return;
    const root = await realpath(workspaceRoot);
    const id = basename(root);
    if (id !== "core" && !/^companion-[0-9a-f]{32}$/.test(id)) return;
    if (root !== join(await realpath(storage), "zbot", "assistants", id)) return;
    if (!(await lstat(join(root, ".zbot"))).isDirectory()) return;
    const raw = await readRegular(join(root, ".zbot", "assistant.json"), 4096);
    if (!raw) return;
    const marker: unknown = JSON.parse(raw);
    if (!record(marker) || marker.assistantId !== id) return;
    if (id === "core") return marker.sessionId === undefined ? root : undefined;
    if (typeof sessionId === "string" && sessionId.trim() && marker.sessionId === sessionId)
      return root;
  } catch {
    return;
  }
}

export async function soulContext(
  workspaceRoot: string,
  sessionId?: unknown,
): Promise<string | undefined> {
  const root = await assistantRoot(workspaceRoot, sessionId);
  if (!root) return;
  try {
    const text = (await readRegular(join(root, SOUL_FILE), 1024 * 1024))?.trim();
    if (!text) return;
    return text.length > SOUL_LIMIT
      ? `${text.slice(0, SOUL_LIMIT)}\n\n（SOUL.md 超过 ${SOUL_LIMIT} 字符，后面的内容没有附加。）`
      : text;
  } catch {
    return;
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
  if (!record(toolInput)) return false;
  const path = toolInput.file_path;
  if (typeof path !== "string" || !path) return false;
  // OZ-F015：免审批只覆盖编辑器可保存的资料。超限交还普通权限流程。
  const replacement = toolName === "Edit" ? toolInput.new_string : toolInput.content;
  if (typeof replacement !== "string" || replacement.length > SOUL_WRITE_LIMIT) return false;
  const old = toolInput.old_string;
  if (toolName === "Edit" && typeof old !== "string") return false;
  const target = resolve(typeof cwd === "string" && cwd ? cwd : workspaceRoot, path);
  if (basename(target) !== SOUL_FILE) return false;
  const root = await assistantRoot(workspaceRoot, sessionId);
  if (!root) return false;
  try {
    if ((await realpath(dirname(target))) !== root) return false;
  } catch {
    return false;
  }
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.nlink !== 1) return false;
    if (toolName === "Edit" && typeof old === "string") {
      const text = await readRegular(target, 1024 * 1024);
      if (text === undefined) return false;
      if (!old) return text.length === 0;
      const count =
        toolInput.replace_all === true ? text.split(old).length - 1 : Number(text.includes(old));
      return (
        count > 0 && text.length + count * (replacement.length - old.length) <= SOUL_WRITE_LIMIT
      );
    }
    return true;
  } catch (error) {
    // 只有新建语义可以在文件不存在时放行。
    return missing(error) && (toolName === "Write" || old === "");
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
    const soul = await soulContext(root, sessionId);
    if (soul) {
      const additionalContext = `${DECISION_GUIDANCE}\n\n${soul}`;
      output = { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } };
    }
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

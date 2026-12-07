import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ZbotHookOutput } from "./contract.js";

/** Host 在每位助理的专属工作区写入的资料文件；CLI 只在启动和压缩时重读 AGENTS.md，资料改为每轮注入。 */
export const PROFILE_FILE = join(".zbot", "profile.md");
const PROFILE_LIMIT = 8000;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function profileContext(
  workspaceRoot: string,
  sessionId?: unknown,
): Promise<string | undefined> {
  try {
    // 已载入的 Hook 也要复核名册标记。移除后立即停止；岗位只注入该小 bot 自己的会话。
    const marker: unknown = JSON.parse(
      await readFile(join(workspaceRoot, ".zbot", "assistant.json"), "utf8"),
    );
    if (!record(marker) || (typeof marker.sessionId === "string" && marker.sessionId !== sessionId))
      return undefined;
    const text = (await readFile(join(workspaceRoot, PROFILE_FILE), "utf8")).trim();
    return text ? text.slice(0, PROFILE_LIMIT) : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const event: unknown = JSON.parse(input);
  if (!record(event)) throw new Error("无效的 Hook 事件");
  if (event.hook_event_name !== "UserPromptSubmit") return;
  const root = event.workspace_root ?? event.cwd;
  if (typeof root !== "string" || !root) throw new Error("缺少 Hook 的项目根目录");
  const additionalContext = await profileContext(root, event.session_id ?? event.sessionId);
  if (additionalContext) {
    const output: ZbotHookOutput = {
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
    };
    process.stdout.write(JSON.stringify(output));
  }
}

// Node 22.16 尚无 import.meta.main。按真实入口区分直接启动与插件宿主的 import，避免读两次 stdin。
const entry = process.argv[1];
const isMain =
  import.meta.main ?? (entry && pathToFileURL(await realpath(entry)).href === import.meta.url);
if (isMain) await main();

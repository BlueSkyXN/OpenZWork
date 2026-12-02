import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { record } from "./operations.js";
import { profileContext, readProfile } from "./profile.js";

async function isAssistantProject(data: string, event: Record<string, unknown>): Promise<boolean> {
  const expected = resolve(data, "workspace");
  // 宿主提供会话的固定项目根。直接运行脚本的调用方仍按原有 cwd 约定判断。
  if (event.workspace_root === undefined) {
    return typeof event.cwd === "string" && relative(expected, event.cwd) === "";
  }
  if (typeof event.workspace_root !== "string" || !event.workspace_root)
    throw new Error("缺少 Hook 的项目根目录");
  if (relative(expected, event.workspace_root) === "") return true;
  const [assistant, project] = await Promise.all([
    realpath(expected),
    realpath(event.workspace_root),
  ]);
  return relative(assistant, project) === "";
}

export async function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const event: unknown = JSON.parse(input);
  if (!record(event)) throw new Error("无效的 Hook 事件");
  const data = process.env.ZCODE_PLUGIN_DATA;
  if (!data) throw new Error("缺少 Zbot 插件数据目录");
  if (!(await isAssistantProject(data, event))) return;

  const hookEventName = event.hook_event_name;
  if (hookEventName === "UserPromptSubmit") {
    const additionalContext = profileContext(await readProfile(data));
    if (additionalContext) {
      process.stdout.write(
        JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }),
      );
    }
  } else if (
    hookEventName === "PreToolUse" &&
    (event.tool_name === "WebFetch" || event.tool_name === "WebSearch")
  ) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName,
          permissionDecision: "deny",
          permissionDecisionReason: "Zbot 在获准的项目会话中交办联网任务。",
        },
      }),
    );
  }
}

// Node 22.16 尚无 import.meta.main。按真实入口区分直接启动与插件宿主的 import，避免读两次 stdin。
const entry = process.argv[1];
const isMain =
  import.meta.main ?? (entry && pathToFileURL(await realpath(entry)).href === import.meta.url);
if (isMain) await main();

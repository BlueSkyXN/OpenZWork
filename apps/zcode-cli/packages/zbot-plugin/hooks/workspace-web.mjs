import { normalize, resolve } from "node:path";

const normalized = (p) =>
  process.platform === "win32" ? normalize(p).toLowerCase() : normalize(p);

export async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  const data = process.env.ZCODE_PLUGIN_DATA;
  if (
    data &&
    typeof event.cwd === "string" &&
    normalized(resolve(data, "workspace")) === normalized(resolve(event.cwd)) &&
    ["WebFetch", "WebSearch"].includes(event.tool_name)
  ) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Zbot 在获准的项目会话中交办联网任务。",
        },
      }),
    );
  }
}

if (!process.argv.includes("__zcode-plugin-host")) {
  await main();
}

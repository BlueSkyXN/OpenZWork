import { relative, resolve } from "node:path";
import { readProfile, profileContext } from "./profile.js";
import { record } from "./operations.js";

// CLI 只在助理项目注册此 hook；仍按真实 cwd 校验，避免插件复用时混入其他会话。
export async function main() {
  const root = process.env.ZCODE_PLUGIN_DATA;
  if (!root) return;
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const event: unknown = JSON.parse(input);
  if (
    record(event) &&
    event.hook_event_name === "UserPromptSubmit" &&
    typeof event.cwd === "string" &&
    relative(resolve(root, "workspace"), resolve(event.cwd)) === ""
  ) {
    const additionalContext = profileContext(await readProfile(root));
    if (additionalContext)
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
        }),
      );
  }
}

if (!process.argv.includes("__zcode-plugin-host")) {
  await main();
}

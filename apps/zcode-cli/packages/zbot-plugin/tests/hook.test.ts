import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
const hooks = new URL("../hooks/", import.meta.url);
const data = join(process.cwd(), "fixture data");
it("匹配两种联网工具，只在自己的项目目录拒绝，其他会话或工具照常执行", () => {
  const config = JSON.parse(readFileSync(new URL("hooks.json", hooks), "utf8")).hooks.PreToolUse[0];
  const matcher = new RegExp("^(?:" + config.matcher + ")$");
  expect(matcher.test("WebFetch")).toBe(true);
  expect(matcher.test("WebSearch")).toBe(true);
  expect(matcher.test("Read")).toBe(false);
  const command = (tool: string, cwd: string) => {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("workspace-web.mjs", hooks))],
      {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd,
          tool_name: tool,
        }),
        encoding: "utf8",
        env: { ...process.env, ZCODE_PLUGIN_DATA: data },
      },
    );
    expect(child.status).toBe(0);
    return child.stdout;
  };
  for (const tool of ["WebFetch", "WebSearch"]) {
    expect(
      JSON.parse(command(tool, join(data, "workspace"))).hookSpecificOutput.permissionDecision,
    ).toBe("deny");
    expect(command(tool, join(data, "other project"))).toBe("");
  }
  expect(command("Read", join(data, "workspace"))).toBe("");
});

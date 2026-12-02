import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  HookEventName,
  ZCODE_PLUGIN_HOST_COMMAND,
  createSessionId,
  createTraceId,
  createTurnId,
  type HookMatcherConfig,
} from "@zcode/contracts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/index.js";
import {
  ZBOT_PLUGIN_ID,
  resolveZbotRuntimeHooks,
} from "../../adapters/src/plugins/zbot-hooks-openzwork.js";
import { createConfiguredHookRunner } from "../../core/src/hooks/index.js";
import { saveProfile } from "../src/profile.js";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const hooksDir = new URL("../hooks/", import.meta.url);
const rawHooksJson = JSON.parse(readFileSync(new URL("hooks.json", hooksDir), "utf8")) as {
  hooks: Record<string, HookMatcherConfig[]>;
};

it("匹配两种联网工具且声明失败即拒绝，只在自己的项目目录拦截", () => {
  const preTool = rawHooksJson.hooks.PreToolUse![0]!;
  expect(preTool.hooks[0]?.onError).toBe("deny");
  const matcher = new RegExp("^(?:" + preTool.matcher + ")$");
  expect(matcher.test("WebFetch")).toBe(true);
  expect(matcher.test("WebSearch")).toBe(true);
  expect(matcher.test("Read")).toBe(false);

  const data = join(process.cwd(), "fixture data");
  const command = (tool: string, cwd: string, extraArgs: string[] = []) => {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("workspace-web.mjs", hooksDir)), ...extraArgs],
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
  // __zcode-plugin-host 导入阶段跳过顶层自执行，交由导出 main() 单次运行。
  expect(command("WebFetch", join(data, "workspace"), [ZCODE_PLUGIN_HOST_COMMAND])).toBe("");
  for (const [entry, payload, expected] of [
    [
      fileURLToPath(new URL("workspace-web.mjs", hooksDir)),
      { hook_event_name: "PreToolUse", cwd: join(data, "workspace"), tool_name: "WebSearch" },
      '"permissionDecision":"deny"',
    ],
    [
      join(pluginRoot, "dist", "profile-hook.js"),
      { hook_event_name: "UserPromptSubmit", cwd: join(data, "workspace") },
      "",
    ],
  ] as const) {
    const hosted = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import { pathToFileURL } from 'node:url'; const mod = await import(pathToFileURL(process.argv[2]).href); await mod.main();",
        ZCODE_PLUGIN_HOST_COMMAND,
        entry,
      ],
      {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: { ...process.env, ZCODE_PLUGIN_DATA: data },
      },
    );
    expect(hosted.status).toBe(0);
    if (expected) expect(hosted.stdout).toContain(expected);
  }
});

it("按宿主类型重写 Zbot 工作区 hooks，普通工作区与非 Zbot 插件保持隔离", () => {
  const dataPath = "/tmp/zbot data";
  const workspace = join(dataPath, "workspace");
  expect(resolveZbotRuntimeHooks("other@plugin", dataPath, "/tmp/other", rawHooksJson.hooks)).toBe(
    rawHooksJson.hooks,
  );
  expect(resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, dataPath, "/tmp/other", rawHooksJson.hooks)).toEqual(
    {},
  );

  const nodeHooks = resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, dataPath, workspace, rawHooksJson.hooks, {
    execPath: "/opt/node/bin/node",
    isSea: false,
    platform: "darwin",
  });
  expect(nodeHooks.UserPromptSubmit?.[0]?.hooks[0]).toMatchObject({
    type: "process",
    command: "/opt/node/bin/node",
    args: ["${ZCODE_PLUGIN_ROOT}/dist/profile-hook.js"],
    onError: "allow",
  });
  expect(nodeHooks.PreToolUse?.[0]?.hooks[0]).toMatchObject({
    type: "process",
    command: "/opt/node/bin/node",
    args: ["${ZCODE_PLUGIN_ROOT}/hooks/workspace-web.mjs"],
    onError: "deny",
  });

  const seaHooks = resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, dataPath, workspace, rawHooksJson.hooks, {
    execPath: "C:\\Program Files\\OpenZWork\\zcode.exe",
    isSea: true,
    platform: "win32",
  });
  expect(seaHooks.PreToolUse?.[0]?.hooks[0]).toMatchObject({
    type: "process",
    command: "C:\\Program Files\\OpenZWork\\zcode.exe",
    args: [ZCODE_PLUGIN_HOST_COMMAND, "${ZCODE_PLUGIN_ROOT}/hooks/workspace-web.mjs"],
    onError: "deny",
  });

  const electronPosix = resolveZbotRuntimeHooks(
    ZBOT_PLUGIN_ID,
    dataPath,
    workspace,
    rawHooksJson.hooks,
    {
      electron: "44.0.0",
      execPath: "/Applications/OpenZWork's Helper",
      isSea: false,
      platform: "darwin",
    },
  );
  expect(electronPosix.UserPromptSubmit?.[0]?.hooks[0]).toMatchObject({
    type: "command",
    command:
      "ELECTRON_RUN_AS_NODE=1 '/Applications/OpenZWork'\\''s Helper' \"$ZCODE_PLUGIN_ROOT/dist/profile-hook.js\"",
  });

  const electronWin = resolveZbotRuntimeHooks(
    ZBOT_PLUGIN_ID,
    dataPath,
    workspace,
    rawHooksJson.hooks,
    {
      electron: "44.0.0",
      execPath: "C:\\Program Files\\OpenZWork\\OpenZWork.exe",
      isSea: false,
      platform: "win32",
    },
  );
  expect(electronWin.PreToolUse?.[0]?.hooks[0]).toMatchObject({
    type: "command",
    command:
      'set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\OpenZWork\\OpenZWork.exe" "%ZCODE_PLUGIN_ROOT%\\hooks\\workspace-web.mjs"',
    onError: "deny",
  });
});

it.skipIf(process.platform === "win32")(
  "PATH 无 node 时仍能注入补充记忆并拦截联网工具，且联网 hook 异常时按拒绝收口",
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "zbot-no-node-hook-"));
    const shOnlyBin = join(temp, "bin");
    const dataPath = join(temp, "data", ZBOT_PLUGIN_ID);
    const workspace = join(dataPath, "workspace");
    await mkdir(shOnlyBin, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await symlink("/bin/sh", join(shOnlyBin, "sh"));
    await saveProfile(dataPath, "", {
      name: "Zbot",
      role: "跟进跨项目委托",
      memory: "NO_SYSTEM_NODE_MEMORY_TOKEN",
    });

    const plugin = {
      id: ZBOT_PLUGIN_ID,
      name: "zbot",
      rootPath: pluginRoot,
      dataPath,
    };
    const attachPlugin = (events: Record<string, HookMatcherConfig[]>) =>
      Object.fromEntries(
        Object.entries(events).map(([event, matchers]) => [
          event,
          matchers.map((m) => ({
            ...m,
            hooks: m.hooks.map((h) => ({ ...h, plugin })),
          })),
        ]),
      );

    const execution = new NodeExecutionAdapter({
      processEnv: {
        HOME: temp,
        PATH: shOnlyBin,
      },
      outputRootDir: join(temp, "exec"),
    });

    try {
      for (const runtime of [
        { execPath: process.execPath, isSea: false, platform: process.platform },
        {
          electron: "44.0.0",
          execPath: process.execPath,
          isSea: false,
          platform: process.platform,
        },
      ]) {
        const events = resolveZbotRuntimeHooks(
          ZBOT_PLUGIN_ID,
          dataPath,
          workspace,
          attachPlugin(rawHooksJson.hooks),
          runtime,
        );
        const runner = createConfiguredHookRunner({
          config: { enabled: true, timeoutMs: 5000, maxOutputBytes: 16384, events },
          executionPort: execution,
          getWorkingDirectory: () => workspace,
        })!;

        const promptRes = await runner.run({
          cwd: workspace,
          hookEventName: HookEventName.UserPromptSubmit,
          mode: "build",
          prompt: "检查进展",
          sessionId: createSessionId("zbot-hook"),
          timestamp: new Date().toISOString(),
          traceId: createTraceId(),
          turnId: createTurnId("turn-1"),
        });
        expect(promptRes.additionalContexts.join("\n")).toContain("NO_SYSTEM_NODE_MEMORY_TOKEN");

        const webRes = await runner.run({
          cwd: workspace,
          hookEventName: HookEventName.PreToolUse,
          mode: "build",
          riskLevel: "low",
          sessionId: createSessionId("zbot-hook"),
          timestamp: new Date().toISOString(),
          toolCallId: "call-web",
          toolInput: { url: "https://example.com" },
          toolName: "WebFetch",
          traceId: createTraceId(),
        });
        expect(webRes.permissionBehavior).toBe("deny");
      }

      // 故障场景：脚本缺失或异常退出时，PreToolUse 因 onError: "deny" 仍必须阻断联网工具。
      const brokenRunner = createConfiguredHookRunner({
        config: {
          enabled: true,
          timeoutMs: 5000,
          maxOutputBytes: 16384,
          events: {
            PreToolUse: [
              {
                matcher: "WebFetch|WebSearch",
                hooks: [
                  {
                    type: "process",
                    command: process.execPath,
                    args: [join(temp, "missing-hook.mjs")],
                    onError: "deny",
                    plugin,
                  },
                ],
              },
            ],
          },
        },
        executionPort: execution,
        getWorkingDirectory: () => workspace,
      })!;
      const brokenRes = await brokenRunner.run({
        cwd: workspace,
        hookEventName: HookEventName.PreToolUse,
        mode: "build",
        riskLevel: "low",
        sessionId: createSessionId("zbot-hook"),
        timestamp: new Date().toISOString(),
        toolCallId: "call-broken",
        toolInput: { url: "https://example.com" },
        toolName: "WebFetch",
        traceId: createTraceId(),
      });
      expect(brokenRes.permissionBehavior).toBe("deny");
    } finally {
      await execution.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
);

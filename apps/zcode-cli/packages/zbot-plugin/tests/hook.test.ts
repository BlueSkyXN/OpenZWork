import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  HookEventName,
  HookProcessConfigSchema,
  ZCODE_PLUGIN_HOST_COMMAND,
  createSessionId,
  createTraceId,
  createTurnId,
  type HookMatcherConfig,
} from "@zcode/contracts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/index.js";
import { createNodePluginAdapter } from "../../adapters/src/plugins/index.js";
import {
  ZBOT_PLUGIN_ID,
  resolveZbotRuntimeHooks,
} from "../../adapters/src/plugins/zbot-hooks-openzwork.js";
import {
  createOfficialPluginPreparation,
  resolveOfficialPluginRoots,
} from "../../bootstrap/src/app/bundled-plugins.js";
import { OFFICIAL_PLUGIN_DEFINITIONS } from "../../bootstrap/src/app/official-plugin-definitions.js";
import { createConfiguredHookRunner } from "../../core/src/hooks/index.js";
import { saveProfile } from "../src/profile.js";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const entry = join(pluginRoot, "dist", "workspace-hook.js");
const rawHooks = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8"))
  .hooks as Record<string, HookMatcherConfig[]>;
const reason = "Zbot 在获准的项目会话中交办联网任务。";
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zbot hook "));
  temps.push(dir);
  const data = join(dir, "data", ZBOT_PLUGIN_ID);
  const workspace = join(data, "workspace");
  const child = join(workspace, "notes");
  const emptyPath = join(dir, "empty-bin");
  await mkdir(child, { recursive: true });
  await mkdir(emptyPath);
  await saveProfile(data, "", { name: "Zbot", role: "", memory: "PROFILE_FIXTURE" });
  const config = {
    dirs: [],
    enabled: true,
    enabledPlugins: { [ZBOT_PLUGIN_ID]: true },
    extraKnownMarketplaces: {},
    options: {},
    suppressedBuiltins: [],
  };
  return { dir, data, workspace, child, emptyPath, config };
}

it("从专属项目发现 Hook，切换 cwd 后继续使用会话根；独立子项目和普通项目零挂载", async () => {
  const { dir, data, workspace, child, emptyPath, config } = await fixture();
  const alias = join(dir, "project alias");
  await symlink(workspace, alias, process.platform === "win32" ? "junction" : "dir");
  const adapter = createNodePluginAdapter({ storageRoot: dir });
  const execution = new NodeExecutionAdapter({
    processEnv: { PATH: emptyPath, HOME: dir, SystemRoot: process.env.SystemRoot },
    outputRootDir: join(dir, "exec"),
  });
  const discover = (workingDirectory: string) =>
    adapter.discoverPlugins({
      storageRoot: dir,
      config,
      workingDirectory,
      env: {},
      officialPluginRoots: [pluginRoot],
    });
  try {
    expect((await discover(dir)).hooks).toEqual({});
    expect((await discover(child)).hooks).toEqual({});
    const atRoot = await discover(workspace);
    expect(atRoot.hooks.PreToolUse?.[0]?.hooks[0]).toMatchObject({
      type: "process",
      onError: "deny",
    });
    const found = await discover(alias);
    expect(found.hooks).toEqual(atRoot.hooks);
    const runner = createConfiguredHookRunner({
      config: { enabled: true, timeoutMs: 5000, maxOutputBytes: 16384, events: found.hooks },
      executionPort: execution,
      getWorkingDirectory: () => child,
      getWorkspaceRoot: () => alias,
    })!;
    const common = {
      cwd: child,
      mode: "build" as const,
      sessionId: createSessionId("zbot-hook"),
      timestamp: new Date().toISOString(),
      traceId: createTraceId(),
    };
    const prompt = await runner.run({
      ...common,
      hookEventName: HookEventName.UserPromptSubmit,
      turnId: createTurnId("turn"),
      prompt: "查看进展",
    });
    expect(prompt.additionalContexts.join("\n")).toContain("PROFILE_FIXTURE");
    const preTool = (toolName: string) =>
      ({
        ...common,
        hookEventName: HookEventName.PreToolUse,
        riskLevel: "low" as const,
        toolCallId: "fixture",
        toolInput: {},
        toolName,
      }) as const;
    for (const name of ["WebFetch", "WebSearch"]) {
      expect(await runner.run(preTool(name))).toMatchObject({
        permissionBehavior: "deny",
        hookPermissionDecisionReason: reason,
      });
    }
    expect((await runner.run(preTool("Read"))).permissionBehavior).toBeUndefined();

    // 让执行器读取一个缺少脚本的隔离插件目录，继续使用发现到的真实策略。
    const pre = found.hooks.PreToolUse![0]!;
    const hook = pre.hooks[0]!;
    const broken = createConfiguredHookRunner({
      config: {
        enabled: true,
        timeoutMs: 5000,
        maxOutputBytes: 16384,
        events: {
          PreToolUse: [
            {
              ...pre,
              hooks: [{ ...hook, plugin: { ...hook.plugin!, dataPath: data, rootPath: dir } }],
            },
          ],
        },
      },
      executionPort: execution,
      getWorkingDirectory: () => child,
      getWorkspaceRoot: () => alias,
    })!;
    expect(await broken.run(preTool("WebFetch"))).toMatchObject({
      permissionBehavior: "deny",
      hookPermissionDecisionReason: expect.stringContaining("hook failed"),
    });
  } finally {
    adapter.dispose();
    await execution.close();
  }
});

it("同一份 argv 支持 Node、Electron 和 SEA，宿主标记不会从插件配置读入", async () => {
  const { data, workspace } = await fixture();
  const execPath = "C:\\Program Files\\Work %test%\\OpenZWork.exe";
  for (const runtime of [
    { execPath, isSea: false },
    { execPath, isSea: false, electron: "44.7.0" },
    { execPath, isSea: true },
  ]) {
    const events = await resolveZbotRuntimeHooks(
      ZBOT_PLUGIN_ID,
      data,
      workspace,
      rawHooks,
      runtime,
    );
    const args = [
      ...(runtime.isSea ? [ZCODE_PLUGIN_HOST_COMMAND] : []),
      "${ZCODE_PLUGIN_ROOT}/dist/workspace-hook.js",
    ];
    for (const [event, onError] of [
      ["UserPromptSubmit", "allow"],
      ["PreToolUse", "deny"],
    ] as const) {
      expect(events[event]?.[0]?.hooks[0]).toMatchObject({
        type: "process",
        command: execPath,
        args,
        onError,
        builtinNodeRuntime: runtime.electron ? "electron" : "node",
      });
    }
  }
  // 在当前系统仅截取发给执行器的请求，验证 Windows 含空格和百分号的路径作为 argv 原样传递。
  const electron = await resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, data, workspace, rawHooks, {
    execPath,
    isSea: false,
    electron: "44.7.0",
  });
  const execution = new NodeExecutionAdapter({});
  const run = vi.spyOn(execution, "run").mockRejectedValue(new Error("capture request"));
  try {
    const runner = createConfiguredHookRunner({
      config: { enabled: true, events: electron, timeoutMs: 5000, maxOutputBytes: 16384 },
      executionPort: execution,
      getWorkingDirectory: () => workspace,
      getWorkspaceRoot: () => workspace,
    })!;
    await runner.run({
      cwd: workspace,
      hookEventName: HookEventName.UserPromptSubmit,
      mode: "build",
      prompt: "fixture",
      sessionId: createSessionId("binding"),
      traceId: createTraceId(),
      turnId: createTurnId("turn"),
      timestamp: new Date().toISOString(),
    });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      command: { mode: "argv", file: execPath },
      env: { set: { ELECTRON_RUN_AS_NODE: "1" } },
    });
  } finally {
    await execution.close();
  }
  expect(
    HookProcessConfigSchema.parse({
      type: "process",
      command: "example",
      builtinNodeRuntime: "electron",
    }),
  ).not.toHaveProperty("builtinNodeRuntime");
  expect(await resolveZbotRuntimeHooks("other@plugin", data, workspace, rawHooks)).toBe(rawHooks);
});

it("真实 CLI 插件宿主调用导出的 main，独立执行和导入均只处理一次输入", async () => {
  const { dir, data, workspace, child, emptyPath } = await fixture();
  const cli = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
  const run = (args: string[], input: object) => {
    const result = spawnSync(process.execPath, args, {
      input: JSON.stringify(input),
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        HOME: dir,
        ZCODE_STORAGE_DIR: dir,
        PATH: emptyPath,
        ZCODE_PLUGIN_DATA: data,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const hosted = ["--import", import.meta.resolve("tsx"), cli, ZCODE_PLUGIN_HOST_COMMAND, entry];
  const prompt = { hook_event_name: "UserPromptSubmit", workspace_root: workspace, cwd: child };
  for (const args of [[entry], hosted]) {
    expect(JSON.parse(run(args, prompt)).hookSpecificOutput.additionalContext).toContain(
      "PROFILE_FIXTURE",
    );
    expect(
      JSON.parse(run(args, { ...prompt, hook_event_name: "PreToolUse", tool_name: "WebSearch" }))
        .hookSpecificOutput.permissionDecisionReason,
    ).toBe(reason);
    expect(run(args, { ...prompt, workspace_root: dir })).toBe("");
  }
}, 20000);

it("0.2.1 缓存升级后读取新 Hook，沿用插件启用状态、资料与委托", async () => {
  const { dir, data, workspace, config } = await fixture();
  const legacy = join(dir, "cache", "zcode-plugins-official", "zbot", "0.2.1");
  await mkdir(join(legacy, ".zcode-plugin"), { recursive: true });
  await writeFile(
    join(legacy, ".zcode-plugin", "plugin.json"),
    JSON.stringify({ name: "zbot", version: "0.2.1" }),
  );
  for (const file of [
    "dist/extension.js",
    "dist/view.html",
    "dist/web-client.js",
    "dist/profile-hook.js",
    "templates/AGENTS.md",
    "hooks/workspace-web.mjs",
  ]) {
    await mkdir(dirname(join(legacy, file)), { recursive: true });
    await writeFile(join(legacy, file), "");
  }
  await writeFile(
    join(legacy, ".zcode-plugin-seed.json"),
    JSON.stringify({
      version: 1,
      source: "filesystem",
      marketplace: "zcode-plugins-official",
      plugin: "zbot",
      pluginVersion: "0.2.1",
    }),
  );
  await writeFile(
    join(legacy, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { hooks: [{ type: "command", command: "node old-hook.js", onError: "allow" }] },
        ],
      },
    }),
  );
  await writeFile(join(data, "state.json"), "existing assignments");
  const profile = await readFile(join(data, "profile.json"), "utf8");
  // 模拟新版 seed 未准备好：完整的旧版资源也缺少新入口，不能作为同一套 Hook 的降级缓存。
  const definition = OFFICIAL_PLUGIN_DEFINITIONS.find((p) => p.name === "zbot")!;
  const preparation = createOfficialPluginPreparation();
  vi.spyOn(preparation, "prepare").mockResolvedValue([definition]);
  try {
    expect(await resolveOfficialPluginRoots({ storageRoot: dir, preparation })).not.toContain(
      legacy,
    );
  } finally {
    await preparation.dispose();
  }
  const roots = await resolveOfficialPluginRoots({ storageRoot: dir });
  const adapter = createNodePluginAdapter({ storageRoot: dir });
  try {
    const found = await adapter.discoverPlugins({
      storageRoot: dir,
      workingDirectory: workspace,
      config,
      env: {},
      officialPluginRoots: roots,
    });
    const zbot = found.plugins.find((p) => p.id === ZBOT_PLUGIN_ID)!;
    const version = JSON.parse(await readFile(join(pluginRoot, "package.json"), "utf8")).version;
    expect(version).not.toBe("0.2.1");
    expect(zbot).toMatchObject({
      enabled: true,
      version,
      dataPath: data,
      rootPath: join(dir, "cache", "zcode-plugins-official", "zbot", version),
    });
    expect(found.hooks.PreToolUse?.[0]?.hooks[0]).toMatchObject({
      type: "process",
      onError: "deny",
      plugin: { rootPath: zbot.rootPath },
    });
    expect(await readFile(join(zbot.rootPath, "dist", "workspace-hook.js"), "utf8")).toBe(
      await readFile(entry, "utf8"),
    );
    expect(await readFile(join(data, "profile.json"), "utf8")).toBe(profile);
    expect(await readFile(join(data, "state.json"), "utf8")).toBe("existing assignments");
  } finally {
    adapter.dispose();
  }
}, 30000);

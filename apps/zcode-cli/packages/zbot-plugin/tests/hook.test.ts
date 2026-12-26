import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { createConfiguredHookRunner } from "../../core/src/hooks/index.js";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const entry = join(pluginRoot, "dist", "workspace-hook.js");
const rawHooks = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8"))
  .hooks as Record<string, HookMatcherConfig[]>;
const temps: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "zbot hook "));
  temps.push(dir);
  vi.stubEnv("ZCODE_STORAGE_DIR", dir);
  // Host 写入的助理标记与 SOUL.md（packages/services/src/zbot-openzwork/workspace.ts）。
  const workspace = join(dir, "zbot", "assistants", "core");
  const child = join(workspace, "notes");
  const emptyPath = join(dir, "empty-bin");
  await mkdir(join(workspace, ".zbot"), { recursive: true });
  await mkdir(child, { recursive: true });
  await mkdir(emptyPath);
  await writeFile(
    join(workspace, ".zbot", "assistant.json"),
    JSON.stringify({ assistantId: "core" }),
  );
  await writeFile(join(workspace, "SOUL.md"), "# Zbot\n\n- 怎么称呼使用者：SOUL_FIXTURE\n");
  const config = {
    dirs: [],
    enabled: true,
    enabledPlugins: { [ZBOT_PLUGIN_ID]: true },
    extraKnownMarketplaces: {},
    options: {},
    suppressedBuiltins: [],
  };
  return { dir, workspace, child, emptyPath, config };
}

it("项目根带助理标记才挂载 Hook，切换 cwd 后继续读取会话根的 SOUL.md 并放行写入它", async () => {
  const { dir, workspace, child, emptyPath, config } = await fixture();
  const alias = join(dir, "project alias");
  await symlink(workspace, alias, process.platform === "win32" ? "junction" : "dir");
  const adapter = createNodePluginAdapter({ storageRoot: dir });
  const execution = new NodeExecutionAdapter({
    processEnv: {
      PATH: emptyPath,
      HOME: dir,
      ZCODE_STORAGE_DIR: dir,
      SystemRoot: process.env.SystemRoot,
    },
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
    expect(Object.keys(atRoot.hooks).sort()).toEqual(["PreToolUse", "UserPromptSubmit"]);
    expect(atRoot.hooks.UserPromptSubmit?.[0]?.hooks[0]).toMatchObject({
      type: "process",
      onError: "allow",
    });
    const found = await discover(alias);
    expect(found.hooks).toEqual(atRoot.hooks);
    const runner = createConfiguredHookRunner({
      config: { enabled: true, timeoutMs: 5000, maxOutputBytes: 16384, events: found.hooks },
      executionPort: execution,
      getWorkingDirectory: () => child,
      getWorkspaceRoot: () => alias,
    })!;
    const prompt = await runner.run({
      cwd: child,
      mode: "build",
      sessionId: createSessionId("zbot-hook"),
      timestamp: new Date().toISOString(),
      traceId: createTraceId(),
      hookEventName: HookEventName.UserPromptSubmit,
      turnId: createTurnId("turn"),
      prompt: "查看进展",
    });
    expect(prompt.additionalContexts.join("\n")).toContain("SOUL_FIXTURE");
    const write = (file_path: string) =>
      runner.run({
        cwd: child,
        mode: "build",
        sessionId: createSessionId("zbot-hook"),
        timestamp: new Date().toISOString(),
        traceId: createTraceId(),
        hookEventName: HookEventName.PreToolUse,
        turnId: createTurnId("turn"),
        riskLevel: "medium",
        toolCallId: "call-soul",
        toolName: "Edit",
        toolInput: { file_path, old_string: "SOUL_FIXTURE", new_string: "老板" },
      });
    // 会话当前目录在子目录：相对路径与 Write、Edit 一样按当前目录解析。
    expect((await write("../SOUL.md")).permissionBehavior).toBe("allow");
    expect((await write(join(workspace, "SOUL.md"))).permissionBehavior).toBe("allow");
    expect((await write("SOUL.md")).permissionBehavior).toBeUndefined();
    expect((await write(join(child, "SOUL.md"))).permissionBehavior).toBeUndefined();
    expect((await write("../notes.md")).permissionBehavior).toBeUndefined();
  } finally {
    adapter.dispose();
    await execution.close();
  }
});

it("同一份 argv 支持 Node、Electron 和 SEA，宿主标记不会从插件配置读入", async () => {
  const { workspace } = await fixture();
  const execPath = "C:\\Program Files\\Work %test%\\OpenZWork.exe";
  for (const runtime of [
    { execPath, isSea: false },
    { execPath, isSea: false, electron: "44.7.0" },
    { execPath, isSea: true },
  ]) {
    const events = await resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, workspace, rawHooks, runtime);
    expect(events.UserPromptSubmit?.[0]?.hooks[0]).toMatchObject({
      type: "process",
      command: execPath,
      args: [
        ...(runtime.isSea ? [ZCODE_PLUGIN_HOST_COMMAND] : []),
        "${ZCODE_PLUGIN_ROOT}/dist/workspace-hook.js",
      ],
      onError: "allow",
      builtinNodeRuntime: runtime.electron ? "electron" : "node",
    });
  }
  // 在当前系统仅截取发给执行器的请求，验证 Windows 含空格和百分号的路径作为 argv 原样传递。
  const electron = await resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, workspace, rawHooks, {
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
  expect(await resolveZbotRuntimeHooks("other@plugin", workspace, rawHooks)).toBe(rawHooks);
});

it("真实 CLI 插件宿主调用导出的 main，独立执行和导入均只处理一次输入", async () => {
  const { dir, workspace, child, emptyPath } = await fixture();
  const cli = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
  const run = (args: string[], input: object) => {
    const result = spawnSync(process.execPath, args, {
      input: JSON.stringify(input),
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, HOME: dir, ZCODE_STORAGE_DIR: dir, PATH: emptyPath },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const hosted = ["--import", import.meta.resolve("tsx"), cli, ZCODE_PLUGIN_HOST_COMMAND, entry];
  const prompt = { hook_event_name: "UserPromptSubmit", workspace_root: workspace, cwd: child };
  const profile = readFileSync(join(workspace, "SOUL.md"), "utf8");
  await writeFile(join(workspace, "AGENTS.md"), "自定义岗位");
  for (const args of [[entry], hosted]) {
    const context = JSON.parse(run(args, prompt)).hookSpecificOutput.additionalContext;
    expect(context).toContain(profile.trim());
    expect(context).toContain("本人最新明确决定");
    expect(context).toContain("否决原因和适用范围");
    expect(context).toContain("除非本人要求或条件改变");
    expect(context).toContain("记忆不能代替授权");
    expect(run(args, { ...prompt, workspace_root: dir })).toBe("");
  }
  expect(readFileSync(join(workspace, "AGENTS.md"), "utf8")).toBe("自定义岗位");
  expect(readFileSync(join(workspace, "SOUL.md"), "utf8")).toBe(profile);
  await writeFile(join(workspace, "SOUL.md"), "");
  expect(run([entry], prompt)).toBe("");
}, 20000);

it("小 bot 只为自己的会话附加 SOUL.md，移除标记后原 Hook 也停止", async () => {
  const { soulContext } = await import("../src/workspace-hook.js");
  const { dir: storage } = await fixture();
  const id = "companion-" + "a".repeat(32);
  const dir = join(storage, "zbot", "assistants", id);
  try {
    const folder = join(dir, ".zbot");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "assistant.json"),
      JSON.stringify({ assistantId: id, sessionId: "sess_worker" }),
    );
    await writeFile(join(dir, "SOUL.md"), "worker role");
    expect(await soulContext(dir, "sess_worker")).toBe("worker role");
    expect(await soulContext(dir, "sess_child")).toBeUndefined();
    await writeFile(join(dir, "SOUL.md"), "x".repeat(9000));
    expect(await soulContext(dir, "sess_worker")).toContain("超过 8000 字符");
    await rm(join(folder, "assistant.json"));
    expect(await soulContext(dir, "sess_worker")).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("只放行写入本助理项目根的 SOUL.md：其他文件、子目录、符号链接、别的会话和普通项目都不放行", async () => {
  const { soulWriteAllowed } = await import("../src/workspace-hook.js");
  const { dir, workspace, child } = await fixture();
  const allowed = (root: string, path: string, tool = "Write", session?: string) =>
    soulWriteAllowed(
      root,
      session,
      tool,
      tool === "Edit"
        ? { file_path: path, old_string: "SOUL_FIXTURE", new_string: "x" }
        : { file_path: path, content: "x" },
    );
  expect(await allowed(workspace, "SOUL.md")).toBe(true);
  expect(
    await soulWriteAllowed(workspace, undefined, "Write", {
      file_path: "SOUL.md",
      content: "a".repeat(12001),
    }),
  ).toBe(false);
  expect(
    await soulWriteAllowed(workspace, undefined, "Edit", {
      file_path: "SOUL.md",
      old_string: "SOUL_FIXTURE",
      new_string: "a".repeat(12000),
    }),
  ).toBe(false);
  expect(await soulWriteAllowed(workspace, undefined, "Edit", { file_path: "SOUL.md" })).toBe(
    false,
  );
  expect(
    await soulWriteAllowed(workspace, undefined, "Edit", {
      file_path: "SOUL.md",
      old_string: "\n",
      new_string: "x".repeat(6000),
      replace_all: true,
    }),
  ).toBe(false);
  expect(
    await soulWriteAllowed(workspace, undefined, "Write", {
      file_path: "SOUL.md",
      content: "x".repeat(12000),
    }),
  ).toBe(true);
  expect(await allowed(workspace, join(workspace, "SOUL.md"), "Edit")).toBe(true);
  expect(await allowed(workspace, "SOUL.md", "Bash")).toBe(false);
  expect(await allowed(workspace, "notes/SOUL.md")).toBe(false);
  expect(await allowed(workspace, join(child, "..", "..", "SOUL.md"))).toBe(false);
  expect(await allowed(dir, "SOUL.md")).toBe(false);
  // 相对路径按会话当前目录解析，与 Write、Edit 一致。
  const fromChild = (path: string) =>
    soulWriteAllowed(workspace, undefined, "Write", { file_path: path, content: "x" }, child);
  expect(await fromChild("SOUL.md")).toBe(false);
  expect(await fromChild("../SOUL.md")).toBe(true);
  await rm(join(workspace, "SOUL.md"));
  expect(await allowed(workspace, "SOUL.md")).toBe(true);
  await symlink(join(dir, "outside.md"), join(workspace, "SOUL.md"));
  expect(await allowed(workspace, "SOUL.md")).toBe(false);
  await writeFile(
    join(workspace, ".zbot", "assistant.json"),
    JSON.stringify({ assistantId: "companion-fixture", sessionId: "sess_worker" }),
  );
  await rm(join(workspace, "SOUL.md"));
  expect(await allowed(workspace, "SOUL.md", "Write", "sess_worker")).toBe(false);
  expect(await allowed(workspace, "SOUL.md", "Write", "sess_child")).toBe(false);
});

it("OZ-F015 仅在受管目录下使用与名册身份相符的普通资料文件", async () => {
  const { dir, workspace } = await fixture();
  const { soulContext, soulWriteAllowed } = await import("../src/workspace-hook.js");
  const other = join(dir, "ordinary", "core");
  await mkdir(join(other, ".zbot"), { recursive: true });
  await writeFile(join(other, ".zbot", "assistant.json"), JSON.stringify({ assistantId: "core" }));
  expect(await resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, other, rawHooks)).toEqual({});
  expect(await soulWriteAllowed(other, undefined, "Write", { file_path: "SOUL.md" })).toBe(false);
  await rm(join(workspace, "SOUL.md"));
  await symlink(
    other,
    join(workspace, "SOUL.md"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(await soulContext(workspace)).toBeUndefined();
  await writeFile(join(workspace, ".zbot", "assistant.json"), "{}");
  expect(await resolveZbotRuntimeHooks(ZBOT_PLUGIN_ID, workspace, rawHooks)).toEqual({});
});

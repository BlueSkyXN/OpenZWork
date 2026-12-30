import { errorMonitor } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ZCODE_VERSION } from "@zcode/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { IRemoteBackend, StdioStream } from "../src/remote/backend.js";
import { createCloseEventController } from "../src/remote/closeEvent.js";
import { deployServer } from "../src/remote/deploy.js";

// 只替换清单来源、安装和其他组件。版本、功能标记、SHA 以及是否强刷均走真实判断。
const { install, agent } = vi.hoisted(() => ({ install: vi.fn(), agent: vi.fn() }));
vi.mock("@zcode/server/remote/remoteAssetLiveIdentity.js", async (original) => ({
  ...(await original<typeof import("../src/remote/remoteAssetLiveIdentity.js")>()),
  createFreshRemoteAssetManifestRefResolver: () => async () => ({
    manifest: { components: [{ id: "server-bundle", sha256: "a".repeat(64) }] },
  }),
}));
vi.mock("@zcode/server/remote/remoteAssetInstaller.js", () => ({
  LocalUploadAssetInstaller: class {
    installFile = install;
  },
}));
vi.mock("@zcode/server/remote/remoteAssetDeployDecision.js", () => ({
  createRemoteComponentVersionResolver: () => async () => null,
  deployNodeRuntime: vi.fn(),
  deployNodePtyPrebuilds: vi.fn(),
  logDeployRequired: vi.fn(),
}));
vi.mock("@zcode/server/remote/zcodeAgentDeploy.js", () => ({ deployZCodeAgentRuntime: agent }));
vi.mock("@zcode/server/remote/runtimeToolDeploy.js", () => ({ deployRuntimeTools: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function fixture(options: { markerMissing?: boolean; shaMismatch?: boolean } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const stdout = new PassThrough({ allowHalfOpen: true });
  const stderr = new PassThrough();
  const exit = createCloseEventController();
  const commands: string[] = [];
  const env = { platform: "linux", arch: "x64" };
  const backend: IRemoteBackend = {
    dispose() {},
    detect: async () => env,
    exists: async () => true,
    readFile: async (path) =>
      JSON.stringify({
        id: path.endsWith("/server-bundle.json") ? "server-bundle" : "glm",
        platformArch: "linux-x64",
        sha256: (options.shaMismatch ? "b" : "a").repeat(64),
      }),
    upload: async () => {
      throw new Error("unexpected upload");
    },
    async exec(command): Promise<StdioStream> {
      commands.push(command);
      if (command.endsWith(" --version")) {
        return { stdin: stdout, stdout, stderr, onClose: exit.event };
      }
      const io = new PassThrough();
      io.end();
      const done = createCloseEventController();
      done.fire(options.markerMissing && command.includes(" -e ") ? 2 : 0);
      return { stdin: io, stdout: io, stderr: io, onClose: done.event };
    },
  };
  const run = (force = false) =>
    deployServer(backend, env, { deployLockMode: "caller-serialized", force });
  const check = async (pending: Promise<boolean>, decision: "skip" | "refresh" | "repair") => {
    // OW-P121：检查失败和制品修复不能误加版本变化标记，主包与 Agent 的强刷决定要一致。
    await expect(pending).resolves.toBe(decision !== "skip");
    expect(install).toHaveBeenCalledTimes(decision === "skip" ? 0 : 1);
    if (decision !== "skip") {
      expect(install).toHaveBeenCalledWith(
        expect.objectContaining({
          componentId: "server-bundle",
          forceRefresh: decision === "refresh",
        }),
      );
    }
    expect(commands.some((cmd) => cmd.includes("pendingRefreshAppVersion"))).toBe(
      decision === "refresh",
    );
    expect(agent.mock.calls[0]?.[2].force).toBe(decision === "refresh");
  };
  return { stdout, stderr, exit, commands, run, check };
}

it.each([
  ["同版本全部晚到", "", ZCODE_VERSION, "skip"],
  ["同版本分段", ZCODE_VERSION.slice(0, 2), ZCODE_VERSION.slice(2), "skip"],
  ["不同版本的后缀晚到", ZCODE_VERSION, "-other", "refresh"],
] as const)("%s，退出后继续等到 stdout 读完", async (_, prefix, suffix, decision) => {
  const { stdout, exit, commands, run, check } = fixture();
  const pending = run();
  await nextTurn();
  if (prefix) stdout.push(prefix);
  exit.fire(0);
  await nextTurn();
  expect(commands).toHaveLength(1);
  expect(agent).not.toHaveBeenCalled();
  stdout.push(`${suffix}\n`);
  stdout.push(null);
  await check(pending, decision);
});

it("订阅前已退出的同版本命令仍能读到缓冲数据", async () => {
  const { stdout, exit, run, check } = fixture();
  stdout.push(Buffer.from(ZCODE_VERSION));
  stdout.push(null);
  exit.fire(0);
  await check(run(), "skip");
});

it("显式强制部署仍跳过版本探测", async () => {
  const { run, check, commands } = fixture();
  await check(run(true), "refresh");
  expect(commands.some((cmd) => cmd.endsWith(" --version"))).toBe(false);
});

it.each([
  ["同版本", ZCODE_VERSION, 0, {}, "skip"],
  ["非零退出仍按完整文本比较", ZCODE_VERSION, 3, {}, "skip"],
  ["版本不同", "different", 0, {}, "refresh"],
  ["缺少标记", ZCODE_VERSION, 0, { markerMissing: true }, "repair"],
  ["制品不同", ZCODE_VERSION, 0, { shaMismatch: true }, "repair"],
] as const)("%s，先读完时还要等退出通知", async (_, text, code, options, decision) => {
  const { stdout, exit, commands, run, check } = fixture(options);
  const pending = run();
  stdout.push(text);
  stdout.push(null);
  await nextTurn();
  expect(stdout.readableEnded).toBe(true);
  expect(commands).toHaveLength(1);
  exit.fire(code);
  await check(pending, decision);
});

it.each(["提前关闭", "stdout 错误", "stderr 错误"] as const)("%s不能接受版本前缀", async (mode) => {
  const { stdout, stderr, exit, run, check } = fixture();
  const pending = run();
  await nextTurn();
  stdout.push(ZCODE_VERSION);
  exit.fire(0);
  if (mode === "提前关闭") stdout.destroy();
  else (mode === "stdout 错误" ? stdout : stderr).destroy(new Error("read failed"));
  await check(pending, "repair");
});

it("订阅前已经关闭的流不会残留监听器", async () => {
  const { stdout, stderr, exit, run, check } = fixture();
  stdout.destroy();
  stderr.destroy();
  await nextTurn();
  exit.fire(0);
  await check(run(), "repair");
  for (const output of [stdout, stderr]) {
    expect(output.listenerCount("error")).toBe(0);
    expect(output.listenerCount("close")).toBe(0);
  }
});

it("stderr 已正常关闭时仍可读取同版本输出", async () => {
  const { stdout, stderr, exit, run, check } = fixture();
  stderr.destroy();
  await nextTurn();
  stdout.end(ZCODE_VERSION);
  exit.fire(0);
  await check(run(), "skip");
  expect(stderr.listenerCount("error")).toBe(0);
  expect(stderr.listenerCount("close")).toBe(0);
});

it.each(["stdout", "stderr"] as const)("%s 已销毁但错误尚未派发时仍保护进程", async (side) => {
  const { stdout, stderr, exit, run, check } = fixture();
  const output = side === "stdout" ? stdout : stderr;
  const reported = vi.fn();
  output.once(errorMonitor, reported);
  await Promise.resolve();
  output.destroy(new Error("pending failure"));
  expect(output.closed).toBe(true);
  expect(reported).not.toHaveBeenCalled();
  exit.fire(0);
  await check(run(), "repair");
  expect(reported).toHaveBeenCalledOnce();
  expect(output.listenerCount("error")).toBe(0);
});

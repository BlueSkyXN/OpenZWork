import { errorMonitor, getEventListeners } from "node:events";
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
  return { stdout, stderr, exit, commands, run, check, backend, env };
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

const phases = ["锁前", "锁内", "调用方串行"] as const;

function controlledRead(phase: (typeof phases)[number], releaseCode = 0) {
  const f = fixture();
  const controller = new AbortController();
  const locks: string[] = [];
  const unsubscribe = vi.fn();
  const exec = f.backend.exec;
  let probes = 0;
  f.backend.exec = async (command) => {
    // 由真实的 acquireRemoteDeployLock 申请和释放，内存流只扮演锁持有进程。
    const holder = command.match(/\.deploy\.lock\.holder-([\da-f-]+)\.sh/);
    if (holder) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const done = createCloseEventController();
      locks.push("lock");
      stdout.write(`zcode-deploy-lock-acquired:${holder[1]}\n`);
      stdin.on("data", (chunk) => {
        expect(chunk.toString()).toBe(`zcode-deploy-lock-release:${holder[1]}\n`);
        locks.push("unlock");
        stdout.end();
        stderr.end();
        done.fire(releaseCode);
      });
      return { stdin, stdout, stderr, onClose: done.event };
    }
    if (!command.endsWith(" --version")) return exec(command);
    if (++probes !== (phase === "锁内" ? 2 : 1)) {
      const stdout = new PassThrough();
      stdout.end(ZCODE_VERSION);
      const done = createCloseEventController();
      done.fire(0);
      return { stdin: stdout, stdout, stderr: new PassThrough().end(), onClose: done.event };
    }
    const stream = await exec(command);
    return {
      ...stream,
      onClose(listener) {
        const sub = stream.onClose(listener);
        return {
          dispose() {
            sub.dispose();
            unsubscribe();
          },
        };
      },
    };
  };
  const run = () =>
    deployServer(f.backend, f.env, {
      signal: controller.signal,
      deployLockMode: phase === "调用方串行" ? "caller-serialized" : "remote",
    });
  const checkReleased = () => {
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(unsubscribe).toHaveBeenCalledOnce();
    for (const event of ["data", "end", "finish"]) expect(f.stdout.listenerCount(event)).toBe(0);
  };
  return { ...f, run, locks, controller, checkReleased };
}

// OW-P121：先观察取消是否已结算和解锁，再补发版本后缀，防止靠迟到的 EOF 才结束。
it.each(phases)("%s等待版本时取消，迟到的版本差异不能触发更新", async (phase) => {
  const { stdout, stderr, exit, run, locks, controller, commands, checkReleased } =
    controlledRead(phase);
  const canceled = vi.fn();
  const pending = run().catch(canceled);
  await nextTurn();
  stdout.push(ZCODE_VERSION);
  exit.fire(0);
  await nextTurn();
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
  const before = commands.slice();
  const reason = new Error("stop version check");
  controller.abort(reason);
  await nextTurn();
  expect(canceled.mock.calls[0]?.[0]).toBe(reason);
  expect(locks).toEqual(phase === "锁内" ? ["lock", "unlock"] : []);
  checkReleased();
  stdout.push("-other");
  stdout.push(null);
  stderr.destroy(new Error("late error"));
  stdout.destroy();
  await pending;
  await nextTurn();
  expect(commands).toEqual(before);
  expect(install).not.toHaveBeenCalled();
  expect(agent).not.toHaveBeenCalled();
  for (const output of [stdout, stderr]) {
    expect(output.listenerCount("error")).toBe(0);
    expect(output.listenerCount("close")).toBe(0);
  }
});

it.each(phases)("%s先读完版本但未退出时也可取消", async (phase) => {
  const { stdout, exit, run, locks, controller, checkReleased } = controlledRead(phase);
  const canceled = vi.fn();
  const pending = run().catch(canceled);
  await nextTurn();
  stdout.end(ZCODE_VERSION);
  await nextTurn();
  controller.abort();
  await nextTurn();
  expect(canceled.mock.calls[0]?.[0]).toMatchObject({ name: "AbortError" });
  expect(locks).toEqual(phase === "锁内" ? ["lock", "unlock"] : []);
  checkReleased();
  exit.fire(0);
  await pending;
  expect(agent).not.toHaveBeenCalled();
});

it.each(phases)("%s未取消时仍按完整版本跳过主包并解除订阅", async (phase) => {
  const { stdout, exit, run, locks, check, checkReleased } = controlledRead(phase);
  const pending = run();
  await nextTurn();
  exit.fire(0);
  await nextTurn();
  stdout.end(ZCODE_VERSION);
  await check(pending, "skip");
  expect(locks).toEqual(phase === "调用方串行" ? [] : ["lock", "unlock"]);
  checkReleased();
});

it("锁内已判定版本不同，读取待刷新状态时取消仍不写标记", async () => {
  const { backend, controller, commands, exit, stdout, run, locks } = controlledRead("锁内");
  const read = backend.readFile;
  backend.readFile = async (path) => {
    if (path.endsWith("/glm.json")) controller.abort("stop");
    return read(path);
  };
  stdout.end(`${ZCODE_VERSION}-other`);
  exit.fire(0);
  await expect(run()).rejects.toMatchObject({ name: "AbortError" });
  expect(locks).toEqual(["lock", "unlock"]);
  expect(commands.some((cmd) => cmd.includes("pendingRefreshAppVersion"))).toBe(false);
  expect(install).not.toHaveBeenCalled();
  expect(agent).not.toHaveBeenCalled();
});

it("锁内取消和解锁同时失败时保留两个错误", async () => {
  const { controller, run, exit, locks, checkReleased } = controlledRead("锁内", 1);
  const pending = run();
  await nextTurn();
  exit.fire(0);
  const reason = new Error("stop version check");
  controller.abort(reason);
  await expect(pending).rejects.toMatchObject({
    name: "AggregateError",
    errors: [
      reason,
      expect.objectContaining({ message: expect.stringContaining("release failed") }),
    ],
  });
  expect(locks).toEqual(["lock", "unlock"]);
  checkReleased();
});

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { constants } from "node:fs";
import { mkdtempDisposable, open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "vitest";
import { installHostBrokenPipeGuard } from "../src/host/hostBrokenPipeGuard.js";
import { createHostUncaughtExceptionHandler } from "../src/host/hostUncaughtExceptionGuard.js";

const channels = ["stdout", "stderr"] as const;
type Channel = (typeof channels)[number];

// 结果走独立 IPC，避免用已经断开的流报告错误。写入只在父进程确认读端关闭后发生。
const childScript = `
import { fstat } from "node:fs";
import { promisify } from "node:util";
const [channel, guardUrl] = process.argv.slice(1);
const stream = process[channel];
let reported = false;
const finish = (message, status, error) => {
  // Windows 等待致命回执发完时，写入回调安排的 setImmediate 仍可能执行。
  if (reported) return;
  reported = true;
  // OW-P039：保留原码和流状态，不记录写入内容。
  const diagnostic = {
    code: error?.code ?? null,
    errno: error?.errno ?? null,
    syscall: error?.syscall ?? null,
    destroyed: stream.destroyed,
    writableEnded: stream.writableEnded,
    writableFinished: stream.writableFinished,
  };
  process.send({ message, diagnostic }, () => process.exit(status));
};
process.on("uncaughtException", (error) => {
  finish({ uncaught: error.code ?? null }, error.code === "EPIPE" ? 42 : 43, error);
});
if (guardUrl) {
  const { installHostBrokenPipeGuard } = await import(guardUrl);
  installHostBrokenPipeGuard();
}
process.once("message", () => {
  stream.write("x".repeat(256 * 1024), (error) => {
    // 等错误事件先完成分派，再报告子进程是否能继续运行。
    setImmediate(() => finish({ writeError: error?.code ?? null, survived: true }, 0, error));
  });
});
const stat = process.platform === "win32" ? null : await promisify(fstat)(stream.fd);
process.send(stat && !stat.isFIFO() ? { expected: "FIFO", socket: stat.isSocket() } : "ready");
`;

async function runPipeChild(channel: Channel, guarded: boolean) {
  if (process.platform === "win32") return exerciseWriter(channel, guarded);

  // OW-P039：Node 在 Unix 上用套接字模拟 stdio 管道，断开时可能收到 ENOTCONN。
  // 用非阻塞方式依次打开 FIFO 两端，子进程只继承写端，父进程决定何时关闭读端。
  await using dir = await mkdtempDisposable(join(tmpdir(), "host-pipe-"));
  const path = join(dir.path, channel);
  await promisify(execFile)("mkfifo", [path]);
  await using reader = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  await using writer = await open(path, constants.O_WRONLY | constants.O_NONBLOCK);
  return await exerciseWriter(channel, guarded, { reader, writer });
}

async function exerciseWriter(
  channel: Channel,
  guarded: boolean,
  fifo?: { reader: FileHandle; writer: FileHandle },
) {
  const guardUrl = new URL("../src/host/hostBrokenPipeGuard.ts", import.meta.url);
  const output = fifo?.writer.fd ?? "pipe";
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", childScript, channel, guarded ? guardUrl.href : ""],
    {
      stdio: [
        "ignore",
        channel === "stdout" ? output : "ignore",
        channel === "stderr" ? output : "ignore",
        "ipc",
      ],
    },
  );
  const messages: unknown[] = [];
  const diagnostics: unknown[] = [];
  child.on("message", (reply) => {
    if (reply === "ready") return;
    if (reply && typeof reply === "object" && "message" in reply && "diagnostic" in reply) {
      messages.push(reply.message);
      diagnostics.push(reply.diagnostic);
    } else {
      messages.push(reply);
    }
  });
  const closed = once(child, "close");
  const timeout = setTimeout(() => child.kill(), 5_000);
  try {
    const state = await Promise.race([once(child, "message"), closed]);
    assert.equal(
      state[0],
      "ready",
      `${channel} guarded=${guarded} 子进程未就绪：${JSON.stringify(state)}`,
    );
    if (fifo) {
      await fifo.reader.close();
    } else {
      const readEnd = child[channel];
      assert.ok(readEnd, "子进程必须提供待关闭的输出管道");
      const readerClosed = once(readEnd, "close");
      readEnd.destroy();
      await readerClosed;
    }
    await new Promise<void>((resolve, reject) => {
      child.send("write", (error) => (error ? reject(error) : resolve()));
    });
    const [code, signal] = await closed;
    return { code, signal, messages, diagnostics };
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

for (const channel of channels) {
  // OW-P039：不能只断言退出码；装护栏前后都必须实际写到已断开的管道。
  test(`${channel} 读端退出时，仅有护栏的进程在 EPIPE 后存活`, async () => {
    for (const guarded of [false, true]) {
      const { diagnostics, ...actual } = await runPipeChild(channel, guarded);
      assert.deepEqual(
        actual,
        {
          code: guarded ? 0 : 42,
          signal: null,
          messages: guarded ? [{ writeError: "EPIPE", survived: true }] : [{ uncaught: "EPIPE" }],
        },
        JSON.stringify({ channel, guarded, ...actual, diagnostics }),
      );
    }
  });
}

test("两路都只忽略 EPIPE，其他错误把原对象交给 Host 的致命异常分派", () => {
  const streams = [new EventEmitter(), new EventEmitter()];
  installHostBrokenPipeGuard(streams);
  for (const stream of streams) {
    assert.equal(
      stream.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" })),
      true,
    );
    for (const code of ["ENOTCONN", "ECONNRESET"]) {
      const foreign = Object.assign(new Error("unrelated failure mentioning EPIPE"), { code });
      let fatalError: Error | undefined;
      const dispatch = createHostUncaughtExceptionHandler({
        onRecovered: () => assert.fail("非 EPIPE 流错误不应被恢复"),
        onFatal: (error) => (fatalError = error),
      });
      assert.throws(
        () => stream.emit("error", foreign),
        (error: Error) => {
          dispatch(error, "uncaughtException");
          return error === foreign;
        },
      );
      assert.equal(fatalError, foreign);
    }
  }
});

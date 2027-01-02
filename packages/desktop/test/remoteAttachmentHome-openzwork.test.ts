import { errorMonitor } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { IRemoteBackend, StdioStream } from "@zcode/server/remote";
import { createCloseEventController } from "@zcode/server/remote/closeEvent.js";
import { expect, it, vi } from "vitest";
import {
  cleanupRemotePromptAttachment,
  materializeRemotePromptAttachments,
} from "../src/host/remotePromptAttachments.js";

const homeCommand = 'printf %s "$HOME"';
const home = "/home/测试";
const root = `${home}/.openzwork/tmp/prompt-attachments`;

function fixture() {
  // 与 SSH 通道一样，读端收到 EOF 时写端仍可打开。真实退出控制器会向晚订阅者补发退出码。
  const stdout = new PassThrough({ allowHalfOpen: true });
  const stderr = new PassThrough();
  const exit = createCloseEventController();
  const exec = vi.fn(async (command: string): Promise<StdioStream> => {
    if (command === homeCommand) return { stdin: stdout, stdout, stderr, onClose: exit.event };
    const done = createCloseEventController();
    done.fire(0);
    const io = new PassThrough();
    io.end();
    return { stdin: io, stdout: io, stderr: io, onClose: done.event };
  });
  const upload = vi.fn<IRemoteBackend["upload"]>().mockResolvedValue(undefined);
  const backend = { exec, upload };
  const stage = (signal?: AbortSignal) =>
    materializeRemotePromptAttachments(
      {
        content: "/local/a.txt",
        traceId: "trace",
        attachments: [
          {
            kind: "file",
            filename: "a.txt",
            localPath: "/local/a.txt",
            mimeType: "text/plain",
            sizeBytes: 1,
          },
        ],
      },
      { backend, uploadOptions: { signal } },
    );
  const checkUpload = async (pending: ReturnType<typeof stage>) => {
    const result = await pending;
    // OW-P120：校验最后传给上传端的路径，半截绝对路径也不能提前通过。
    expect(result.content.startsWith(`${root}/trace/`)).toBe(true);
    expect(result.attachments?.[0]?.localPath).toBe(result.content);
    expect(upload).toHaveBeenCalledExactlyOnceWith(
      "/local/a.txt",
      result.content,
      expect.anything(),
    );
  };
  return { stdout, stderr, exit, backend, stage, checkUpload };
}

it("订阅前已有输出和退出码，读完缓冲数据后才暂存", async () => {
  const { stdout, exit, stage, checkUpload } = fixture();
  stdout.push(Buffer.from(home));
  stdout.push(null);
  exit.fire(0);
  await checkUpload(stage());
});

it("先读完 stdout 仍要等待退出成功，写端可以保持打开", async () => {
  const { stdout, exit, backend, stage, checkUpload } = fixture();
  const pending = stage();
  stdout.push(home);
  stdout.push(null);
  await nextTurn();
  expect(stdout.readableEnded).toBe(true);
  expect(backend.exec).toHaveBeenCalledTimes(1);
  exit.fire(0);
  await checkUpload(pending);
});

it.each([
  ["全部输出晚到", 0],
  ["UTF-8 跨段", Buffer.byteLength("/home/") + 1],
] as const)("退出成功但%s时，等待完整家目录", async (_, split) => {
  const { stdout, exit, backend, stage, checkUpload } = fixture();
  const bytes = Buffer.from(home);
  const pending = stage();
  await nextTurn();
  if (split) stdout.push(bytes.subarray(0, split));
  exit.fire(0);
  await nextTurn();
  expect(backend.exec).toHaveBeenCalledTimes(1);
  stdout.push(bytes.subarray(split));
  stdout.push(null);
  await checkUpload(pending);
});

it("非零退出立即保留退出码和已收到的诊断，无需等待 stdout", async () => {
  const { stage, stdout, stderr, exit, backend } = fixture();
  const pending = stage();
  await nextTurn();
  stdout.push("/home");
  stderr.write("not allowed");
  exit.fire(17);
  await expect(pending).rejects.toThrow(`exit code 17: ${homeCommand}: not allowed`);
  expect(backend.exec).toHaveBeenCalledTimes(1);
});

it.each(["", "relative"])("完整输出 %j 未通过原有路径校验", async (path) => {
  const { stage, stdout, exit, backend } = fixture();
  stdout.end(path);
  exit.fire(0);
  await expect(stage()).rejects.toThrow("remote HOME is not an absolute path");
  expect(backend.exec).toHaveBeenCalledTimes(1);
});

it.each(["stdout", "stderr", "提前关闭"] as const)("%s 异常时停止使用路径前缀", async (source) => {
  const { stage, stdout, stderr, exit, backend } = fixture();
  const pending = stage();
  await nextTurn();
  stdout.push("/home");
  const failure = new Error("read failed");
  if (source === "提前关闭") {
    exit.fire(0);
    stdout.destroy();
    await expect(pending).rejects.toMatchObject({ code: "ERR_STREAM_PREMATURE_CLOSE" });
  } else {
    (source === "stdout" ? stdout : stderr).destroy(failure);
    await expect(pending).rejects.toBe(failure);
  }
  expect(backend.exec).toHaveBeenCalledTimes(1);
  expect(backend.upload).not.toHaveBeenCalled();
});

it.each(["等退出", "等输出"])("%s时取消，迟到的成功事件不能启动上传", async (phase) => {
  const { stage, stdout, exit, backend } = fixture();
  const controller = new AbortController();
  const pending = stage(controller.signal);
  await nextTurn();
  stdout.push(home);
  if (phase === "等退出") stdout.push(null);
  else exit.fire(0);
  await nextTurn();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  if (phase === "等退出") exit.fire(0);
  else stdout.push(null);
  await nextTurn();
  expect(backend.exec).toHaveBeenCalledTimes(1);
  expect(backend.upload).not.toHaveBeenCalled();
});

it("取消后丢弃迟到的流错误，流关闭时解除错误监听", async () => {
  const { stage, stdout, stderr, backend } = fixture();
  const controller = new AbortController();
  const pending = stage(controller.signal);
  await nextTurn();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  for (const output of [stdout, stderr]) {
    expect(output.listenerCount("data")).toBe(0);
    output.destroy(new Error("channel closed"));
  }
  await nextTurn();
  expect(stdout.listenerCount("error")).toBe(0);
  expect(stderr.listenerCount("error")).toBe(0);
  expect(backend.exec).toHaveBeenCalledTimes(1);
});

// OW-P120：close 已派发时没有第二次关闭可用来清理监听器。
it("接手已关闭的 stdout 和 stderr，不残留错误或关闭监听", async () => {
  const { stage, stdout, stderr, exit, backend } = fixture();
  const closed = vi.fn();
  const reported = vi.fn();
  stdout.once("close", closed);
  stderr.once("close", closed);
  stderr.once("error", reported);
  stdout.destroy();
  stderr.destroy(new Error("already reported"));
  await nextTurn();
  expect(closed).toHaveBeenCalledTimes(2);
  expect(reported).toHaveBeenCalledOnce();
  exit.fire(0);
  await expect(stage()).rejects.toMatchObject({ code: "ERR_STREAM_PREMATURE_CLOSE" });
  for (const output of [stdout, stderr]) {
    expect(output.listenerCount("error")).toBe(0);
    expect(output.listenerCount("close")).toBe(0);
  }
  expect(backend.upload).not.toHaveBeenCalled();
});

it.each(["stdout", "stderr"] as const)("%s 已销毁但错误尚未派发时仍接收原错误", async (side) => {
  const { stage, stdout, stderr, backend } = fixture();
  const output = side === "stdout" ? stdout : stderr;
  const failure = new Error("pending read error");
  const reported = vi.fn();
  // errorMonitor 仅观测事件，不能代替读取器处理 error。
  output.once(errorMonitor, reported);
  await Promise.resolve();
  output.destroy(failure);
  expect(output.closed).toBe(true);
  expect(reported).not.toHaveBeenCalled();
  await expect(stage()).rejects.toBe(failure);
  expect(reported).toHaveBeenCalledWith(failure);
  expect(output.listenerCount("error")).toBe(0);
  expect(output.listenerCount("close")).toBe(0);
  expect(backend.upload).not.toHaveBeenCalled();
});

it("清理也按读完后的私有根目录校验路径", async () => {
  const { stdout, exit, backend } = fixture();
  const ref = `${root}/trace/nonce/a.txt`;
  const pending = cleanupRemotePromptAttachment(backend, ref);
  await nextTurn();
  stdout.push("/home");
  exit.fire(0);
  await nextTurn();
  stdout.push("/测试");
  stdout.push(null);
  await pending;
  expect(backend.exec).toHaveBeenCalledTimes(2);
  expect(backend.exec.mock.calls[1]?.[0]).toContain(`rm -f '${ref}'`);
});

// OW-P125：路径穿越、控制字符与根目录本身都必须被拒绝，不能跳过上传或触发越界删除。
it.each([
  "~/.openzwork/tmp/prompt-attachments",
  "~/.openzwork/tmp/prompt-attachments/",
  "~/.openzwork/tmp/prompt-attachments/../../../secret",
  `${root}`,
  `${root}/a/../../secret`,
  `${root}/trace/./a.txt`,
  `${root}/trace/a.txt\nrm -rf /`,
])("OW-P125：清理拒绝非法或越界附件路径 %j", async (badPath) => {
  const { stdout, exit, backend } = fixture();
  stdout.end(home);
  exit.fire(0);
  await cleanupRemotePromptAttachment(backend, badPath);
  expect(backend.exec).toHaveBeenCalledTimes(1);
});

it("OW-P125：暂存不跳过含 .. 的路径，且清理直接子文件不 rmdir 私有根目录", async () => {
  const { stdout, exit, backend } = fixture();
  stdout.end(home);
  exit.fire(0);
  const traversalPath = "~/.openzwork/tmp/prompt-attachments/../../../secret";
  const result = await materializeRemotePromptAttachments(
    {
      content: traversalPath,
      traceId: "trace",
      attachments: [
        {
          kind: "file",
          filename: "secret",
          localPath: traversalPath,
          mimeType: "text/plain",
          sizeBytes: 1,
        },
      ],
    },
    { backend },
  );
  expect(result.uploadedCount).toBe(1);
  expect(backend.upload).toHaveBeenCalledTimes(1);

  const directChild = `${root}/direct.txt`;
  const cleanupFixture = fixture();
  cleanupFixture.stdout.end(home);
  cleanupFixture.exit.fire(0);
  await cleanupRemotePromptAttachment(cleanupFixture.backend, directChild);
  expect(cleanupFixture.backend.exec).toHaveBeenCalledTimes(2);
  expect(cleanupFixture.backend.exec.mock.calls[1]?.[0]).toBe(`rm -f '${directChild}'`);
});

it("OW-P125：含换行的远端 HOME 输出被拒绝", async () => {
  const { stage, stdout, exit, backend } = fixture();
  stdout.end("/home/banner\n/home/user");
  exit.fire(0);
  await expect(stage()).rejects.toThrow("remote HOME is not an absolute path");
  expect(backend.exec).toHaveBeenCalledTimes(1);
});

// OW-P126：mkdir/chmod 与清理命令在流报错或取消时不得产生未捕获 error 或悬挂订阅。
it.each(["stdout", "stderr"] as const)(
  "OW-P126：waitForRemoteCommand 在 %s 报错时受控拒绝并清理监听",
  async (side) => {
    const cmdStdout = new PassThrough();
    const cmdStderr = new PassThrough();
    const cmdExit = createCloseEventController();
    const exec = vi.fn(async (command: string): Promise<StdioStream> => {
      if (command === homeCommand) {
        const io = new PassThrough();
        io.end(home);
        const done = createCloseEventController();
        done.fire(0);
        return { stdin: io, stdout: io, stderr: io, onClose: done.event };
      }
      return { stdin: cmdStdout, stdout: cmdStdout, stderr: cmdStderr, onClose: cmdExit.event };
    });
    const pending = cleanupRemotePromptAttachment({ exec }, `${root}/trace/nonce/a.txt`);
    await nextTurn();
    const failure = new Error("channel reset during cleanup");
    (side === "stdout" ? cmdStdout : cmdStderr).destroy(failure);
    await expect(pending).rejects.toBe(failure);
    cmdStdout.destroy();
    cmdStderr.destroy();
    await nextTurn();
    expect(cmdStdout.listenerCount("error")).toBe(0);
    expect(cmdStderr.listenerCount("error")).toBe(0);
  },
);

it("OW-P126：暂存在目录创建期间取消时立即中止并清理迟到流错误", async () => {
  const mkdirStdout = new PassThrough();
  const mkdirStderr = new PassThrough();
  const mkdirExit = createCloseEventController();
  const upload = vi.fn<IRemoteBackend["upload"]>().mockResolvedValue(undefined);
  const exec = vi.fn(async (command: string): Promise<StdioStream> => {
    if (command === homeCommand) {
      const io = new PassThrough();
      io.end(home);
      const done = createCloseEventController();
      done.fire(0);
      return { stdin: io, stdout: io, stderr: io, onClose: done.event };
    }
    if (command.startsWith("mkdir -p ")) {
      return {
        stdin: mkdirStdout,
        stdout: mkdirStdout,
        stderr: mkdirStderr,
        onClose: mkdirExit.event,
      };
    }
    const io = new PassThrough();
    io.end();
    const done = createCloseEventController();
    done.fire(0);
    return { stdin: io, stdout: io, stderr: io, onClose: done.event };
  });
  const controller = new AbortController();
  const pending = materializeRemotePromptAttachments(
    {
      content: "/local/a.txt",
      traceId: "trace",
      attachments: [
        {
          kind: "file",
          filename: "a.txt",
          localPath: "/local/a.txt",
          mimeType: "text/plain",
          sizeBytes: 1,
        },
      ],
    },
    { backend: { exec, upload }, uploadOptions: { signal: controller.signal } },
  );
  await nextTurn();
  controller.abort();
  await expect(pending).rejects.toThrow("远端附件上传失败：a.txt");
  expect(upload).not.toHaveBeenCalled();
  mkdirStdout.destroy(new Error("late disconnect"));
  mkdirStderr.destroy();
  await nextTurn();
  expect(mkdirStdout.listenerCount("error")).toBe(0);
  expect(mkdirStderr.listenerCount("error")).toBe(0);
});

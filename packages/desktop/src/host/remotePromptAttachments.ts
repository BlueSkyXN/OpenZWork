import type { IRemoteBackend, RemoteUploadOptions } from "@zcode/server/remote";
import { quotePosixPathArg } from "@zcode/server/remote/posixShell.js";
import type { TraceId, ZCodePromptAttachment } from "@zcode/shared";
import { randomUUID } from "node:crypto";
import { finished, isErrored } from "node:stream";

const REMOTE_PROMPT_ATTACHMENT_ROOT = "~/.openzwork/tmp/prompt-attachments";
const REMOTE_PROMPT_ATTACHMENT_RELATIVE_ROOT = ".openzwork/tmp/prompt-attachments";

export interface RemotePromptAttachmentMaterializeInput {
  taskId?: string;
  content: string;
  traceId: TraceId | string;
  attachments?: ZCodePromptAttachment[];
}

export interface RemotePromptAttachmentMaterializeResult {
  content: string;
  attachments?: ZCodePromptAttachment[];
  uploadedCount: number;
}

export async function materializeRemotePromptAttachments(
  input: RemotePromptAttachmentMaterializeInput,
  options: {
    backend: Pick<IRemoteBackend, "exec" | "upload">;
    uploadOptions?: RemoteUploadOptions;
  },
): Promise<RemotePromptAttachmentMaterializeResult> {
  const attachments = input.attachments;
  if (!attachments || attachments.length === 0) {
    return { ...input, uploadedCount: 0 };
  }

  const replacements = new Map<string, string>();
  const nextAttachments: ZCodePromptAttachment[] = [];
  const signal = options.uploadOptions?.signal;
  let remoteRootPromise: Promise<string> | undefined;
  let uploadedCount = 0;
  let changed = false;

  const getRemoteRoot = () => {
    remoteRootPromise ??= resolveRemotePromptAttachmentRoot(options.backend, signal);
    return remoteRootPromise;
  };

  for (const [index, attachment] of attachments.entries()) {
    const localPath = getAttachmentLocalPath(attachment);
    if (!localPath) {
      nextAttachments.push(attachment);
      continue;
    }

    if (isPathInRoot(localPath, REMOTE_PROMPT_ATTACHMENT_ROOT)) {
      nextAttachments.push(attachment);
      continue;
    }

    const remoteRoot = await getRemoteRoot();
    signal?.throwIfAborted();
    if (isRemotePromptAttachmentPath(localPath, remoteRoot)) {
      nextAttachments.push(attachment);
      continue;
    }

    const remotePath = buildRemotePromptAttachmentPath({
      filename: attachment.filename,
      index,
      root: remoteRoot,
      traceId: input.traceId,
    });

    try {
      await ensureRemotePromptAttachmentDirectory(options.backend, remotePath, remoteRoot, signal);
      if (options.uploadOptions) {
        await options.backend.upload(localPath, remotePath, options.uploadOptions);
      } else {
        await options.backend.upload(localPath, remotePath);
      }
      await lockDownRemotePromptAttachmentFile(options.backend, remotePath, signal);
    } catch (error) {
      // 上传成功但 chmod/后续提交失败时，远端文件已经存在；若只抛错会一直
      // 占用用户空间并绕过 renderer 删除清理。这里在原始失败边界内尽力回收。
      await cleanupRemotePromptAttachment(options.backend, remotePath).catch(() => {});
      throw new Error(`远端附件上传失败：${attachment.filename}`, {
        cause: error,
      });
    }

    // remote workspace 的 agent 只能读取远端文件系统；host localPath 必须先上传并改写。
    nextAttachments.push({
      ...attachment,
      localPath: remotePath,
    } as ZCodePromptAttachment);
    replacements.set(localPath, remotePath);
    uploadedCount += 1;
    changed = true;
  }

  return {
    content: replaceContentPaths(input.content, replacements),
    attachments: changed ? nextAttachments : attachments,
    uploadedCount,
  };
}

/** eager staging 删除入口；只允许操作附件私有根目录下的路径。 */
export async function cleanupRemotePromptAttachment(
  backend: Pick<IRemoteBackend, "exec">,
  remotePath: string,
): Promise<void> {
  const root = await resolveRemotePromptAttachmentRoot(backend);
  if (!isRemotePromptAttachmentPath(remotePath, root)) return;
  const remoteDir = remoteDirname(remotePath);
  // OW-P125：仅当父目录仍严格位于附件私有根内时才清理空目录，防止误删私有根或其上级目录。
  const rmdirSuffix = isRemotePromptAttachmentPath(remoteDir, root)
    ? ` && rmdir ${quotePosixPathArg(remoteDir)} 2>/dev/null || true`
    : "";
  await waitForRemoteCommand(
    backend,
    `rm -f ${quotePosixPathArg(remotePath)}${rmdirSuffix}`,
  );
}

/** host 重建后回收无 renderer 持有者的历史暂存附件。 */
export async function cleanupStaleRemotePromptAttachments(
  backend: Pick<IRemoteBackend, "exec">,
  olderThanMinutes = 24 * 60,
): Promise<void> {
  const root = await resolveRemotePromptAttachmentRoot(backend);
  await waitForRemoteCommand(
    backend,
    `if [ -d ${quotePosixPathArg(root)} ]; then find ${quotePosixPathArg(root)} -type f -mmin +${Math.max(1, Math.floor(olderThanMinutes))} -delete; find ${quotePosixPathArg(root)} -mindepth 1 -depth -type d -empty -delete; fi`,
  );
}

export function buildRemotePromptAttachmentPath(params: {
  filename: string;
  index: number;
  nonce?: string;
  root?: string;
  traceId: TraceId | string;
}): string {
  const traceSegment = sanitizePathSegment(String(params.traceId)).slice(0, 80) || "trace";
  const nonceSegment = sanitizePathSegment(params.nonce ?? createAttachmentNonce()).slice(0, 64);
  const filename = sanitizePathSegment(basenameFromPathLike(params.filename)) || "attachment";
  const indexSegment = String(params.index + 1).padStart(2, "0");
  const root = params.root ?? REMOTE_PROMPT_ATTACHMENT_ROOT;
  return `${root}/${traceSegment}/${nonceSegment}/${indexSegment}-${filename.slice(0, 160)}`;
}

async function ensureRemotePromptAttachmentDirectory(
  backend: Pick<IRemoteBackend, "exec">,
  remotePath: string,
  root: string,
  signal?: AbortSignal,
): Promise<void> {
  const remoteDir = remoteDirname(remotePath);
  const privateDirs = collectRemotePromptAttachmentPrivateDirs(remoteDir, root);
  // prompt 附件可能包含剪贴板、图片和本地文件内容，不能落在公共 /tmp；远端物化前先创建用户私有目录并收紧权限。
  const command = [
    `mkdir -p ${quotePosixPathArg(remoteDir)}`,
    `command chmod 700 ${privateDirs.map((dir) => quotePosixPathArg(dir)).join(" ")}`,
  ].join(" && ");
  await waitForRemoteCommand(backend, command, signal);
}

async function lockDownRemotePromptAttachmentFile(
  backend: Pick<IRemoteBackend, "exec">,
  remotePath: string,
  signal?: AbortSignal,
): Promise<void> {
  await waitForRemoteCommand(backend, `command chmod 600 ${quotePosixPathArg(remotePath)}`, signal);
}

async function resolveRemotePromptAttachmentRoot(
  backend: Pick<IRemoteBackend, "exec">,
  signal?: AbortSignal,
): Promise<string> {
  const homeDir = await readRemoteCommandStdout(backend, 'printf %s "$HOME"', signal);
  const normalizedHome = homeDir.trim().replace(/\/+$/u, "");
  // OW-P125：拒绝含换行或控制字符的异常 HOME 输出，避免登录 Shell 杂讯拼入远端路径。
  if (!normalizedHome.startsWith("/") || hasDisallowedPathControlChar(normalizedHome)) {
    throw new Error("remote HOME is not an absolute path");
  }
  return `${normalizedHome}/${REMOTE_PROMPT_ATTACHMENT_RELATIVE_ROOT}`;
}

async function readRemoteCommandStdout(
  backend: Pick<IRemoteBackend, "exec">,
  command: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const stream = await backend.exec(command);
  const chunks: Buffer[] = [];
  let stderrText = "";
  const onStdout = (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  };
  const onStderr = (chunk: Buffer | string) => {
    stderrText += chunk.toString();
  };

  // OW-P120：SSH 的 onClose 可能只表示命令已退出，此时 stdout 仍有未派发的数据。
  // 等退出成功且读端正常结束再解码，避免把半截路径当成 HOME。双工通道不等写端关闭。
  const done = Promise.withResolvers<void>();
  let exited = false;
  let drained = false;
  attachRemoteStreamErrorGuards(stream, done.reject);
  const stopWatching = finished(stream.stdout, { writable: false, error: false }, (error) => {
    if (error) return done.reject(error);
    drained = true;
    if (exited) done.resolve();
  });
  stream.stdout.on("data", onStdout);
  stream.stderr.on("data", onStderr);
  const subscription = stream.onClose((code) => {
    if (code !== 0) {
      done.reject(
        new Error(
          `remote command failed with exit code ${code}: ${command}${
            stderrText ? `: ${stderrText}` : ""
          }`,
        ),
      );
      return;
    }
    exited = true;
    if (drained) done.resolve();
  });
  const onAbort = () => done.reject(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    await done.promise;
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    subscription.dispose();
    stopWatching();
    stream.stdout.off("data", onStdout);
    stream.stderr.off("data", onStderr);
  }
}

function attachRemoteStreamErrorGuards(
  stream: Pick<Awaited<ReturnType<IRemoteBackend["exec"]>>, "stdout" | "stderr">,
  reject: (error: unknown) => void,
): void {
  // 取消或非零退出后通道仍可能报错。读流关闭时再解除错误监听，避免迟到的 error 使 Host 退出。
  for (const output of [stream.stdout, stream.stderr]) {
    // OW-P120：订阅前已关闭的流不会再发 close。destroy(error) 可先置 closed 再派发错误。
    if ("closed" in output && output.closed === true) {
      if ("errored" in output && output.errored && !isErrored(output)) {
        output.once("error", reject);
      }
      continue;
    }
    output.on("error", reject);
    output.once("close", () => output.off("error", reject));
  }
}

async function waitForRemoteCommand(
  backend: Pick<IRemoteBackend, "exec">,
  command: string,
  signal?: AbortSignal,
): Promise<void> {
  // OW-P126：目录创建、权限收紧与清理命令同样监听流错误、排空输出并支持取消，
  // 避免远端断连触发未捕获 error 导致共享 Window Host 退出或退出订阅泄漏。
  signal?.throwIfAborted();
  const stream = await backend.exec(command);
  const done = Promise.withResolvers<void>();
  attachRemoteStreamErrorGuards(stream, done.reject);
  stream.stdout.resume();
  stream.stderr.resume();
  const subscription = stream.onClose((code) => {
    if (code === 0) {
      done.resolve();
      return;
    }
    done.reject(new Error(`remote command failed with exit code ${code}: ${command}`));
  });
  const onAbort = () => done.reject(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    await done.promise;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    subscription.dispose();
  }
}

function getAttachmentLocalPath(attachment: ZCodePromptAttachment): string | undefined {
  const localPath = attachment.localPath?.trim();
  return localPath ? attachment.localPath : undefined;
}

function isRemotePromptAttachmentPath(path: string, remoteRoot: string): boolean {
  return isPathInRoot(path, REMOTE_PROMPT_ATTACHMENT_ROOT) || isPathInRoot(path, remoteRoot);
}

function hasDisallowedPathControlChar(value: string): boolean {
  return value.includes("\0") || value.includes("\n") || value.includes("\r");
}

function isPathInRoot(path: string, root: string): boolean {
  // OW-P125：禁止控制字符、尾斜杠、根目录自身与 . / .. 路径段，防止绕过私有根目录校验。
  if (!path || path.endsWith("/") || hasDisallowedPathControlChar(path)) return false;
  const normalizedRoot = root.replace(/\/+$/u, "");
  if (!path.startsWith(`${normalizedRoot}/`)) return false;
  const relativeSegments = path.slice(normalizedRoot.length + 1).split("/");
  let hasNonEmptySegment = false;
  for (const segment of relativeSegments) {
    if (!segment) continue;
    if (segment === "." || segment === "..") return false;
    hasNonEmptySegment = true;
  }
  return hasNonEmptySegment;
}

function remoteDirname(remotePath: string): string {
  const slashIndex = remotePath.lastIndexOf("/");
  return slashIndex > 0 ? remotePath.slice(0, slashIndex) : REMOTE_PROMPT_ATTACHMENT_ROOT;
}

function collectRemotePromptAttachmentPrivateDirs(remoteDir: string, root: string): string[] {
  const relativeDir = remoteDir.startsWith(`${root}/`) ? remoteDir.slice(root.length + 1) : "";
  const segments = relativeDir.split("/").filter(Boolean);
  const dirs = [root];
  let current = root;
  for (const segment of segments) {
    current = `${current}/${segment}`;
    dirs.push(current);
  }
  return dirs;
}

function createAttachmentNonce(): string {
  return randomUUID();
}

function replaceContentPaths(content: string, replacements: Map<string, string>): string {
  let next = content;
  const orderedReplacements = [...replacements.entries()].sort(
    ([left], [right]) => right.length - left.length,
  );
  for (const [from, to] of orderedReplacements) {
    next = next.split(from).join(to);
  }
  return next;
}

function basenameFromPathLike(pathLike: string): string {
  const segments = pathLike.split(/[\\/]/u).filter(Boolean);
  return segments.at(-1) ?? pathLike;
}

function sanitizePathSegment(value: string): string {
  const sanitized = value
    .replaceAll("\0", "-")
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+/u, "")
    .replace(/-+$/u, "");
  return sanitized || "attachment";
}

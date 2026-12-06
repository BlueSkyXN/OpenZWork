import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  SAVED_WORKFLOW_FILE_EXTENSION,
  SAVED_WORKFLOW_GLOBAL_DIR,
  SAVED_WORKFLOW_PROJECT_DIR,
  isValidSavedWorkflowName,
} from "@zcode/contracts";
import type { ZbotRuntimeScope } from "@zcode/shared";

export const COMPANION_SESSION_WRITES = [
  "CreateSession",
  "SendToSession",
  "ForkSession",
  "InterruptSession",
  "RenameSession",
  "OpenSession",
  "SetSessionArchived",
  "SetSessionPinned",
];

// 这些入口可以启动通用执行、推进动态工作流或委派后续工作，无法从当前参数证明只读。
const opaqueWriters = new Set([
  "Bash",
  "PowerShell",
  "js",
  "NodeREPL",
  "node_repl",
  "Agent",
  "Task",
  "SendMessage",
  "Workflow",
  "CreateWorkflow",
  "AmendWorkflow",
  "FillWorkflowHole",
  "ResumeWorkflowRun",
  "EvalWorkflowSnippet",
]);

function inside(root: string, path: string) {
  const diff = relative(root, path);
  return !isAbsolute(diff) && diff !== ".." && !diff.startsWith(".." + sep);
}

function toggleLetterCase(name: string): string | null {
  for (let i = name.length - 1; i >= 0; i--) {
    const ch = name[i]!;
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) {
      return name.slice(0, i) + (ch === lower ? upper : lower) + name.slice(i + 1);
    }
  }
  return null;
}

// 修复原因：在 macOS 默认 APFS / Windows NTFS 等大小写不敏感卷上，当目标子目录尚不存在（ENOENT 回退逐级拼接）
// 或盘符/路径段大小写不同，纯字符串 relative 比较会将 /proj/DOCS/a.md 判为不在只读绑定 /proj/docs 内。
// 修复依据：仅在大小写折合命中时，对最深现存祖先目录用同目录项或同挂载卷目录名的 (dev, ino) 实测大小写敏感性。
async function isCaseInsensitiveAt(target: string): Promise<boolean> {
  let dir: string | null = target;
  while (dir) {
    const info = await stat(dir).catch(() => null);
    if (info) {
      dir = info.isDirectory() ? dir : dirname(dir);
      break;
    }
    const parent = dirname(dir);
    dir = parent === dir ? null : parent;
  }
  if (!dir) return process.platform === "darwin" || process.platform === "win32";
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const entry of entries) {
    const toggled = toggleLetterCase(entry);
    if (!toggled || toggled === entry || entries.includes(toggled)) continue;
    const [a, b] = await Promise.all([
      lstat(join(dir, entry)).catch(() => null),
      lstat(join(dir, toggled)).catch(() => null),
    ]);
    if (!a) continue;
    return Boolean(b && a.dev === b.dev && a.ino === b.ino);
  }
  const parent = dirname(dir);
  const toggledBase = parent !== dir ? toggleLetterCase(basename(dir)) : null;
  if (toggledBase && toggledBase !== basename(dir)) {
    const [dirStat, parentStat, toggledStat] = await Promise.all([
      stat(dir).catch(() => null),
      stat(parent).catch(() => null),
      stat(join(parent, toggledBase)).catch(() => null),
    ]);
    if (dirStat && parentStat && dirStat.dev === parentStat.dev) {
      return Boolean(
        toggledStat && dirStat.dev === toggledStat.dev && dirStat.ino === toggledStat.ino,
      );
    }
  }
  return process.platform === "darwin" || process.platform === "win32";
}

async function insideRoot(
  root: string,
  target: string,
  memo: { caseInsensitive?: boolean },
): Promise<boolean> {
  if (inside(root, target)) return true;
  if (!inside(root.toLowerCase(), target.toLowerCase())) return false;
  memo.caseInsensitive ??= await isCaseInsensitiveAt(target);
  return memo.caseInsensitive;
}

async function physical(path: string, links = 0): Promise<string> {
  if (links > 40) throw new Error("请核对目录中的符号链接。");
  try {
    return await realpath(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const info = await lstat(path).catch((e) => {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return null;
  });
  if (info?.isSymbolicLink())
    return physical(resolve(dirname(path), await readlink(path)), links + 1);
  const parent = dirname(path);
  if (parent === path) throw new Error("目录不可用。");
  return join(await physical(parent, links), basename(path));
}

function resolveWriteTarget(tool: string, input: unknown, cwd: string): string | null | undefined {
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const args = input as { file_path?: unknown; notebook_path?: unknown } | null;
    const path = args?.file_path ?? args?.notebook_path;
    return typeof path === "string" && path ? resolve(cwd, path) : null;
  }
  if (tool === "SaveWorkflow") {
    const args = input as { scope?: unknown; name?: unknown; path?: unknown } | null;
    if (!args || typeof args.name !== "string" || !isValidSavedWorkflowName(args.name)) return null;
    if (args.scope !== "project" && args.scope !== "global") return null;
    const dir =
      args.scope === "project"
        ? join(cwd, SAVED_WORKFLOW_PROJECT_DIR)
        : join(homedir(), SAVED_WORKFLOW_GLOBAL_DIR);
    const computed = resolve(cwd, join(dir, `${args.name}${SAVED_WORKFLOW_FILE_EXTENSION}`));
    if (
      args.path !== undefined &&
      (typeof args.path !== "string" || !args.path || resolve(cwd, args.path) !== computed)
    ) {
      return null;
    }
    return computed;
  }
  return undefined;
}

export async function companionToolAccess(
  scope: ZbotRuntimeScope,
  tool: string,
  input: unknown,
  cwd: string,
  workspace: string,
  memory?: string,
  externalMcp = false,
): Promise<"normal" | "deny" | "ask"> {
  if (scope.kind !== "companion") return "normal";
  if (!scope.active || COMPANION_SESSION_WRITES.includes(tool)) return "deny";
  const readonly = scope.bindings.filter((b) => b.access === "read");
  if (
    readonly.length &&
    (externalMcp ||
      tool.startsWith("mcp__") ||
      opaqueWriters.has(tool) ||
      /(?:^|__)node_repl$/.test(tool))
  )
    return "ask";
  const resolved = resolveWriteTarget(tool, input, cwd);
  if (resolved === undefined) return "normal";
  if (resolved === null) return "deny";
  const target = await physical(resolved);
  const memo: { caseInsensitive?: boolean } = {};
  for (const binding of readonly) {
    const root = await physical(binding.path).catch(() => null);
    if (!root || (await insideRoot(root, target, memo))) return "deny";
  }
  const writableRoots = await Promise.all(
    scope.bindings.filter((b) => b.access === "write").map((b) => physical(b.path).catch(() => null)),
  );
  const allowed = [
    await physical(workspace),
    ...writableRoots.filter((root): root is string => root !== null),
  ];
  if (memory) allowed.push(await physical(memory));
  for (const root of allowed) {
    if (await insideRoot(root, target, memo)) return "normal";
  }
  return "deny";
}

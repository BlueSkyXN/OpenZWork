// OpenZWork(OZ-C001)：插件独立运行，不能依赖宿主的 node_modules 或缓存所在位置。
import { lstat, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

const userHome = homedir();
const base = process.env.ZCODE_DATA_BASE_DIR?.trim() || userHome;
export const storageRoot = resolve(
  process.env.ZCODE_STORAGE_DIR?.trim() || resolve(base, ".openzwork"),
);

function inside(root, path) {
  const normalize = (value) => (process.platform === "darwin" ? value.toLowerCase() : value);
  const diff = relative(normalize(root), normalize(path));
  return !isAbsolute(diff) && diff !== ".." && !diff.startsWith(".." + sep);
}

async function optional(operation) {
  try {
    return await operation;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

// 两库检查都通过后才允许创建备份。先解析真实路径，避免目录链接把写入和备份带进原版。
async function checkTarget(path, protectedRoots, scan) {
  const absolute = resolve(path);
  const actual = await optional(realpath(absolute));
  if (protectedRoots.some((root) => inside(root, absolute) || (actual && inside(root, actual)))) {
    throw new Error("Choose an OpenZWork database outside the ZCode user directory: " + absolute);
  }
  if (!actual) {
    if (scan) return absolute;
    throw new Error("Initialize OpenZWork before restoring. Database missing: " + absolute);
  }
  const info = await stat(actual);
  if (!info.isFile() || info.nlink !== 1 || info.size === 0) {
    throw new Error("Choose a populated, unshared OpenZWork database: " + absolute);
  }
  // 预演只读文件头，避免连接 WAL 数据库时在目录中创建共享内存文件。
  if (!scan) {
    const file = await open(actual, "r");
    try {
      const header = Buffer.alloc(16);
      await file.read(header);
      if (header.toString("latin1") !== "SQLite format 3\0") {
        throw new Error("Select an OpenZWork SQLite database: " + actual);
      }
    } finally {
      await file.close();
    }
  }
  // SQLite 写入时还会打开同目录下的日志。旧库的硬链接和日志链接也不能作为目标。
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const file = await optional(lstat(actual + suffix));
    if (file && (!file.isFile() || file.nlink !== 1)) {
      throw new Error("Check the OpenZWork database sidecar: " + actual + suffix);
    }
  }
  return actual;
}

export async function checkRestoreTargets(args, scan) {
  const originals = new Set([resolve(userHome, ".zcode"), resolve(base, ".zcode")]);
  const roots = new Set(originals);
  for (const path of originals) {
    // 原版的子目录或库文件也可能反向链接到目标。只解析根目录会漏掉两端共用的库。
    for (const entry of [
      path,
      resolve(path, "v2/tasks-index.sqlite"),
      resolve(path, "cli/db/db.sqlite"),
    ]) {
      const actual = await optional(realpath(entry));
      if (actual) roots.add(actual);
    }
  }
  const protectedRoots = [...roots];
  const task = await checkTarget(args.taskIndexPath, protectedRoots, scan);
  const cli = await checkTarget(args.cliDbPath, protectedRoots, scan);
  if (inside(task, cli) || inside(cli, task))
    throw new Error("Select two separate OpenZWork databases.");
  if (!scan) {
    console.log("OpenZWork task index: " + task);
    console.log("OpenZWork CLI database: " + cli);
  }
  return { ...args, taskIndexPath: task, cliDbPath: cli };
}

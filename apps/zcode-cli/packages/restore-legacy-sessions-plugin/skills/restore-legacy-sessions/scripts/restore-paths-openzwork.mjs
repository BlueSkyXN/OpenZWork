// OpenZWork(OZ-C001)：插件独立运行，不能依赖宿主的 node_modules 或缓存所在位置。
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const userHome = homedir();
const base = process.env.ZCODE_DATA_BASE_DIR?.trim() || userHome;
const originals = new Set([resolve(userHome, ".zcode"), resolve(base, ".zcode")]);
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

// 先核对目录和每个候选文件再读内容，防止默认目录、工作区或单份快照被链接到其他产品。
export async function collectSnapshots(selected, fallback) {
  const root = await optional(realpath(selected ?? fallback));
  if (!root) return [];
  const outside = () => new Error("Select the snapshot source explicitly with --legacy-dir.");
  if (selected === undefined) {
    const storage = await realpath(storageRoot);
    if (relative(resolve(storage, "v2/sessions"), root) !== "") throw outside();
    for (const origin of originals) {
      for (const path of [origin, resolve(origin, "v2/sessions")]) {
        const actual = await optional(realpath(path));
        if (actual && inside(actual, root)) throw outside();
      }
    }
  }
  const files = [];
  for (const workspace of await readdir(root)) {
    const directory = await realpath(resolve(root, workspace));
    if (!inside(root, directory)) throw outside();
    if (!(await stat(directory)).isDirectory()) continue;
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".json") || name.endsWith(".deleted.json")) continue;
      const file = await realpath(resolve(directory, name));
      if (!inside(root, file)) throw outside();
      const info = await stat(file);
      if (!info.isFile()) continue;
      if (info.nlink !== 1) throw new Error("Select a shared file explicitly with --snapshot.");
      files.push(file);
    }
  }
  return files;
}

// 只检查已写回主库的表。普通只读连接也可能生成 -wal 和 -shm，预演不可改变用户目录。
async function checkRole(path, tables) {
  const { DatabaseSync } = await import("node:sqlite");
  let db;
  try {
    db = new DatabaseSync(pathToFileURL(path).href + "?mode=ro&immutable=1", { readOnly: true });
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (tables.every((name) => table.get(name))) return;
  } catch (error) {
    throw new Error("Cannot read the OpenZWork SQLite database: " + path, { cause: error });
  } finally {
    db?.close();
  }
  throw new Error(
    "Check the OpenZWork SQLite database and close the app before retrying. Expected tables: " +
      tables.join(", ") +
      " in " +
      path,
  );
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
    await checkRole(task, ["tasks"]);
    await checkRole(cli, ["session", "message", "part"]);
    console.log("OpenZWork task index: " + task);
    console.log("OpenZWork CLI database: " + cli);
  }
  return { ...args, taskIndexPath: task, cliDbPath: cli };
}

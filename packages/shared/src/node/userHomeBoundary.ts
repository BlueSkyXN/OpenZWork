import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

// OpenZWork(OZ-C001)：首次安装和导入时末段可能还不存在。沿最近的现存祖先
// 解析目录链接，再拼回待创建的部分，权限或循环链接错误不能当成缺失路径。
export async function resolvePhysicalDataPath(path: string): Promise<string> {
  let candidate = resolve(path);
  const missing: string[] = [];
  let links = 0;
  while (true) {
    try {
      const actual = await realpath(candidate);
      return resolve(actual, ...missing.reverse());
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      // OZ-C001：目标尚未创建时 realpath 也会返回 ENOENT。先展开悬空链接，
      // 否则反向链接会在首次创建资源或控制端点后才生效。
      const entry = await lstat(candidate).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
      });
      if (entry?.isSymbolicLink()) {
        if (++links > 40)
          throw Object.assign(new Error("Too many symbolic links"), { code: "ELOOP" });
        // OZ-C001：目标内部也可能经过目录链接。保留原始路径交给 realpath，
        // 提前用 resolve/join 折叠 .. 会从别名所在目录回退，误判两款产品的归属。
        const target = await readlink(candidate);
        candidate = isAbsolute(target)
          ? target
          : (await realpath(dirname(candidate))) + sep + target;
        continue;
      }
      const parent = dirname(candidate);
      // 缺失目录之后的回退没有可核实的真实父目录。
      if (parent === candidate || basename(candidate) === "..") throw error;
      missing.push(basename(candidate));
      candidate = parent;
    }
  }
}

export async function isUserHomeDirectory(
  directory: string,
  homeDirectory: string = homedir(),
): Promise<boolean> {
  const path = resolve(directory);
  const home = resolve(homeDirectory);
  if (path === home) return true;
  // HOME 可能经符号链接或大小写别名进入工作区；只比字符串会把官方用户根重新当作项目根。
  const [canonicalPath, canonicalHome] = await Promise.all([
    realpath(path).catch(() => path),
    realpath(home).catch(() => home),
  ]);
  return canonicalPath === canonicalHome;
}

// OZ-C001：只用于隔离判断，不改变实际写入路径。缺失段无法靠 realpath 校正大小写，
// 在 macOS 上用同卷现存祖先的另一种大小写核对文件身份，不在用户目录创建探针。
export async function isProtectedDataPath(root: string, target: string): Promise<boolean> {
  const within = (base: string, path: string) => {
    const diff = relative(base, path);
    return !isAbsolute(diff) && diff !== ".." && !diff.startsWith(".." + sep);
  };
  if (within(root, target)) return true;
  if (process.platform !== "darwin" || !within(root.toLowerCase(), target.toLowerCase()))
    return false;
  let device: number | undefined;
  for (let dir = root; dirname(dir) !== dir; dir = dirname(dir)) {
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    device ??= info.dev;
    if (info.dev !== device) break;
    const name = basename(dir);
    const alias = name.replace(/[a-z]/i, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    if (alias === name) continue;
    const other = await lstat(resolve(dirname(dir), alias)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    return other?.dev === info.dev && other.ino === info.ino;
  }
  return true;
}

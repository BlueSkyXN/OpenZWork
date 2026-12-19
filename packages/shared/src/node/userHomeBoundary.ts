import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

// OpenZWork(OZ-C001)：首次安装和导入时末段可能还不存在。沿最近的现存祖先
// 解析目录链接，再拼回待创建的部分，权限或循环链接错误不能当成缺失路径。
export async function resolvePhysicalDataPath(path: string): Promise<string> {
  let candidate = resolve(path);
  const missing: string[] = [];
  while (true) {
    try {
      const actual = await realpath(candidate);
      return resolve(actual, ...missing.reverse());
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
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

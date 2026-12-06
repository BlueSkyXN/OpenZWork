import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** 未建立的子目录沿最近的真实祖先解析，macOS 的路径别名也使用同一身份。 */
export async function canonicalZbotPath(input: string): Promise<string> {
  const path = resolve(input);
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(await canonicalZbotPath(dirname(path)), basename(path));
  }
}

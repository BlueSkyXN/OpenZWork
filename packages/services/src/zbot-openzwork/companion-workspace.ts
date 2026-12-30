import { dirname, join } from "node:path";
import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { withFileLock } from "@zcode/shared/node";

export function companionWorkspaceId(id: string) {
  if (!/^companion-[0-9a-f]{32}$/.test(id)) throw new Error("zbot.companion.changed");
  return id;
}
/** OZ-F015：真实目录逐层确认，避免先递归创建子目录再发现父级已被替换。 */
export async function ensureAssistantDirectory(path: string, create = true) {
  if (create) await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error("zbot.companion.directoryChanged");
}

export async function ensureAssistantRoot(root: string, create = true) {
  await ensureAssistantDirectory(dirname(root), create);
  await ensureAssistantDirectory(root, create);
}

export async function lockAssistant<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
  if (id !== "core") companionWorkspaceId(id);
  return lockWorkspace(root, id, fn);
}
export function lockZbotDispatch<T>(root: string, fn: () => Promise<T>): Promise<T> {
  return lockWorkspace(root, "revision-dispatch", fn);
}
async function lockWorkspace<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
  await ensureAssistantRoot(root);
  await ensureAssistantDirectory(join(root, ".locks"));
  return withFileLock(join(root, ".locks", id), fn);
}
export function lockCompanion<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
  return lockAssistant(root, companionWorkspaceId(id), fn);
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}
async function directory(path: string) {
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    throw new Error("zbot.companion.directoryChanged");
}

/** 只对按内部 ID 推导的目录操作。先移入同卷的清理目录，进程中断后可继续清理。 */
export async function clearCompanionWorkspace(
  root: string,
  id: string,
  remove: boolean,
  templateRoot?: string,
): Promise<void> {
  companionWorkspaceId(id);
  if (!(await exists(root))) return;
  await ensureAssistantRoot(root, false);
  const canonicalRoot = await realpath(root);
  const path = join(canonicalRoot, id);
  const holding = join(canonicalRoot, ".removing");
  const staged = join(holding, id);
  if (await exists(holding)) {
    await directory(holding);
    if (await exists(staged)) {
      await directory(staged);
      if (await exists(path)) throw new Error("zbot.companion.directoryChanged");
      if (remove) await rm(staged, { recursive: true });
      else await rename(staged, path);
      if (remove) return;
    }
  }
  if (!(await exists(path))) return;
  if (!remove && !(await lstat(path)).isDirectory()) return;
  await directory(path);
  const metadata = join(path, ".zbot");
  const marker = join(metadata, "assistant.json");
  if (!(await exists(marker)) && !remove) return;
  if (!remove && !(await lstat(metadata)).isDirectory()) return;
  await directory(metadata);
  if (
    !(await lstat(marker)).isFile() ||
    JSON.parse(await readFile(marker, "utf8")).assistantId !== id
  ) {
    if (!remove) return;
    throw new Error("zbot.companion.directoryChanged");
  }
  if (remove) {
    await mkdir(holding, { recursive: true });
    await directory(holding);
    await rename(path, staged);
    await rm(staged, { recursive: true });
    return;
  }
  if (templateRoot) {
    const instructions = join(path, "AGENTS.md");
    const template = join(templateRoot, "templates", "COMPANION.md");
    if (
      (await exists(instructions)) &&
      (await lstat(instructions)).isFile() &&
      (await exists(template)) &&
      (await readFile(instructions)).equals(await readFile(template))
    )
      await rm(instructions);
  }
  await rm(marker);
}

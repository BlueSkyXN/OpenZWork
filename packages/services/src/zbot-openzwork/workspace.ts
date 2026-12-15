import { constants, copyFile, lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join, normalize } from "node:path";
import {
  companionWorkspaceId,
  ensureAssistantDirectory,
  ensureAssistantRoot,
  lockAssistant,
} from "#src/zbot-openzwork/companion-workspace.js";
import type { IProjectService, VirtualProject } from "#src/project/contract.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";
import { CORE_SOUL, SOUL_FILE } from "#src/zbot-openzwork/soul.js";
import type { ZbotProjectPort, ZbotWorkspacePort } from "#src/zbot-openzwork/service.js";

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/** 写入后改名，Hook 读到的总是完整文件。 */
async function writeAtomic(path: string, content: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { flag: "wx", mode: 0o600 });
  try {
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function regularFile(path: string) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("zbot.companion.directoryChanged");
    return stat;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

// OZ-F015：沿用 CLI 资料 Hook 的字节上限。旧版资料可超过编辑器的 12,000 字符限制，读取时不能截断。
const SOUL_BYTES = 1024 * 1024;
const IDENTITY_BYTES = 4096;
function checkSize(size: number, limit: number) {
  if (size > limit) throw new Error(`请将 Zbot 文件缩小到 ${limit} 字节以内后重试`);
}

async function readText(path: string, limit = SOUL_BYTES): Promise<string | undefined> {
  const before = await regularFile(path);
  if (!before) return undefined;
  checkSize(before.size, limit);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || before.dev !== stat.dev || before.ino !== stat.ino)
      throw new Error("zbot.companion.directoryChanged");
    checkSize(stat.size, limit);
    // 文件可被外部编辑器同时改写。最多多读一字节，发现长度变化就留待重试。
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("Zbot 文件已变化，请重新读取");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      buffer.subarray(0, offset),
    );
  } finally {
    await file.close();
  }
}

async function createOnce(path: string, text: string) {
  try {
    await writeFile(path, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await regularFile(path);
  }
}

/** OZ-F015：受管父目录来自 Host，不能从名册的工作区路径反推可信根。 */
export function createZbotWorkspace(root: string): ZbotWorkspacePort {
  async function confirm(path: string, id = basename(path), create = false) {
    if (id !== "core") companionWorkspaceId(id);
    const workspace = join(root, id);
    if (normalize(path) !== workspace) throw new Error("zbot.companion.directoryChanged");
    await ensureAssistantRoot(root, create);
    await ensureAssistantDirectory(workspace, create);
    if (create) await ensureAssistantDirectory(join(workspace, ".zbot"));
    return workspace;
  }

  return {
    async ensureSoul(workspacePath, initial, profile) {
      const workspace = await confirm(workspacePath);
      await ensureAssistantDirectory(join(workspace, ".zbot"));
      const marker = join(workspace, ".zbot", "soul-initialized-v1");
      if (await regularFile(marker)) return;
      const target = join(workspace, SOUL_FILE);
      // 旧名册已保存但文件写入中断时，以库里最后一次保存为准。空文件同样属于用户编辑。
      if ((await readText(target)) === undefined) {
        const fields =
          profile &&
          [
            profile.name.trim() && `称呼：${profile.name.trim()}`,
            profile.role.trim() && `岗位要求：\n${profile.role.trim()}`,
            profile.memory.trim() && `本人写入的补充记忆：\n${profile.memory.trim()}`,
          ]
            .filter(Boolean)
            .join("\n\n");
        // 旧版允许本人清空全部字段。保存过的空字符串、空文件和从未填写是三种不同状态。
        const fromProfile = fields ? `# 助理资料\n\n${fields}\n` : "";
        const content = profile?.revision
          ? fromProfile
          : ((await readText(join(workspace, ".zbot", "profile.md"))) ?? (fromProfile || initial));
        checkSize(Buffer.byteLength(content), SOUL_BYTES);
        await createOnce(target, content);
      }
      // 同步完成后不再使用历史资料，即使本人之后主动删除了新文件。
      await createOnce(marker, "1\n");
    },
    async readSoul(workspacePath) {
      return (await readText(join(await confirm(workspacePath), SOUL_FILE))) ?? "";
    },
    async writeSoul(workspacePath, content) {
      const target = join(await confirm(workspacePath), SOUL_FILE);
      await regularFile(target);
      await writeAtomic(target, content);
    },
    async prepare(path, templateRoot, assistantId, sessionId) {
      const workspace = await confirm(path, assistantId, true);
      const marker = join(workspace, ".zbot", "assistant.json");
      const identity = `${JSON.stringify({ assistantId, ...(sessionId ? { sessionId } : {}) })}\n`;
      if ((await readText(marker, IDENTITY_BYTES)) !== identity)
        await writeAtomic(marker, identity);
      if (templateRoot) {
        try {
          await copyFile(
            join(templateRoot, "templates", assistantId === "core" ? "AGENTS.md" : "COMPANION.md"),
            join(workspace, "AGENTS.md"),
            constants.COPYFILE_EXCL,
          );
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== "EEXIST" && !isMissing(error)) throw error;
        }
      }
      return workspace;
    },
  };
}

/** OZ-F015：旧会话也能直接打开，不必等到本人进入资料面板才转换。 */
export async function migrateZbotProfiles(
  store: ZbotStore,
  workspace: ZbotWorkspacePort,
  root: string,
): Promise<void> {
  const outcomes = await Promise.allSettled(
    store.listAssistants().map(async (row) => {
      if (
        row.kind === "core" &&
        !row.profile.revision &&
        !row.profile.name &&
        !row.profile.role &&
        !row.profile.memory
      )
        return;
      if (row.workspacePath !== join(root, row.id))
        throw new Error("zbot.companion.directoryChanged");
      await lockAssistant(root, row.id, async () => {
        const current = store.getAssistant(row.id);
        if (!current || current.workspacePath !== row.workspacePath) return;
        await workspace.ensureSoul(
          current.workspacePath,
          current.kind === "core" ? CORE_SOUL : "",
          current.profile,
        );
      });
    }),
  );
  // 单个工作区损坏不拦截其他助理，失败交给 Host 日志，下一次启动或打开资料时重试。
  const failed = outcomes.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

function findProject(projects: readonly VirtualProject[], workspace: string, dedicated = false) {
  const candidates = projects.filter(
    (project) =>
      !project.deleted && project.roots.some((root) => normalize(root.rootPath) === workspace),
  );
  return (
    candidates.find((project) =>
      project.roots.some((root) => root.isPrimary && normalize(root.rootPath) === workspace),
    ) ?? (dedicated ? undefined : candidates[0])
  );
}

/** 按目录查找项目，没有时经项目服务新建；不另存映射。 */
export function createZbotProjects(
  projects: Pick<IProjectService, "readProjects" | "saveProject">,
): ZbotProjectPort {
  const inFlight = new Map<string, Promise<string>>();
  return {
    ensure(workspacePath, name, dedicated) {
      const workspace = normalize(workspacePath);
      const current = inFlight.get(workspace);
      if (current) return current;
      const next = (async () => {
        const existing = findProject(await projects.readProjects(), workspace, dedicated);
        if (existing) return existing.id;
        const created = await projects.saveProject({
          name,
          roots: [workspace],
          primaryRoot: workspace,
        });
        return created.id;
      })().finally(() => {
        if (inFlight.get(workspace) === next) inFlight.delete(workspace);
      });
      inFlight.set(workspace, next);
      return next;
    },
  };
}

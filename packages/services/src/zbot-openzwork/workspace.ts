import { constants, copyFile, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join, normalize } from "node:path";
import type { IProjectService, VirtualProject } from "#src/project/contract.js";
import { SOUL_FILE } from "#src/zbot-openzwork/soul.js";
import type { ZbotProjectPort, ZbotWorkspacePort } from "#src/zbot-openzwork/service.js";

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/** 写入后改名，Hook 读到的总是完整文件。 */
async function writeAtomic(path: string, content: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, content, "utf8");
  await rename(temp, path);
}

async function metadataDirectory(workspace: string) {
  await mkdir(workspace, { recursive: true });
  const companion = /^companion-[0-9a-f]{32}$/.test(basename(workspace));
  if (companion && !(await lstat(workspace)).isDirectory())
    throw new Error("zbot.companion.directoryChanged");
  const dir = join(workspace, ".zbot");
  await mkdir(dir, { recursive: true });
  if (companion && !(await lstat(dir)).isDirectory())
    throw new Error("zbot.companion.directoryChanged");
  return dir;
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return "";
    throw error;
  }
}

/** 专属工作区：每次都确保目录与标记存在；岗位模板只在缺少时写入，之后保留用户编辑。 */
export function createZbotWorkspace(): ZbotWorkspacePort {
  return {
    async ensureSoul(workspacePath, initial) {
      try {
        await writeFile(join(normalize(workspacePath), SOUL_FILE), initial, { flag: "wx" });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== "EEXIST") throw error;
      }
    },
    readSoul: (workspacePath) => readText(join(normalize(workspacePath), SOUL_FILE)),
    writeSoul: (workspacePath, content) =>
      writeAtomic(join(normalize(workspacePath), SOUL_FILE), content),
    async prepare(path, templateRoot, assistantId, sessionId) {
      const workspace = normalize(path);
      await metadataDirectory(workspace);
      await writeAtomic(
        join(workspace, ".zbot", "assistant.json"),
        `${JSON.stringify({ assistantId, ...(sessionId ? { sessionId } : {}) })}\n`,
      );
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

import { constants, copyFile, mkdir } from "node:fs/promises";
import { join, normalize } from "node:path";
import type { IProjectService, VirtualProject } from "#src/project/contract.js";
import type { ZbotProjectPort, ZbotWorkspacePort } from "#src/zbot-openzwork/service.js";

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/** 专属工作区：每次都确保目录存在；岗位模板只在缺少时写入，之后保留用户编辑。 */
export function createZbotWorkspace(): ZbotWorkspacePort {
  return {
    async prepare(path, templateRoot) {
      const workspace = normalize(path);
      await mkdir(workspace, { recursive: true });
      if (templateRoot) {
        try {
          await copyFile(
            join(templateRoot, "templates", "AGENTS.md"),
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

function findProject(projects: readonly VirtualProject[], workspace: string) {
  const candidates = projects.filter(
    (project) =>
      !project.deleted && project.roots.some((root) => normalize(root.rootPath) === workspace),
  );
  return (
    candidates.find((project) =>
      project.roots.some((root) => root.isPrimary && normalize(root.rootPath) === workspace),
    ) ?? candidates[0]
  );
}

/** 按目录查找项目，没有时经项目服务新建；不另存映射。 */
export function createZbotProjects(
  projects: Pick<IProjectService, "readProjects" | "saveProject">,
): ZbotProjectPort {
  const inFlight = new Map<string, Promise<string>>();
  return {
    ensure(workspacePath, name) {
      const workspace = normalize(workspacePath);
      const current = inFlight.get(workspace);
      if (current) return current;
      const next = (async () => {
        const existing = findProject(await projects.readProjects(), workspace);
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

import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { IProjectService } from "#src/project/contract.js";

export async function companionProjects(
  projects: IProjectService,
  hostId: string | undefined,
  base: string,
) {
  if (!hostId) return [];
  const local = await projects.readProjects({ hostId });
  const privateRoot = await realpath(base);
  const candidates = await Promise.all(
    local.map(async (project) => {
      const primary = project.roots.find((root) => root.isPrimary);
      if (project.deleted || project.hostId !== hostId || !primary) return null;
      const root = await realpath(primary.rootPath).catch(() => null);
      if (!root) return null;
      const pathFromData = relative(privateRoot, root);
      if (
        !(isAbsolute(pathFromData) || pathFromData === ".." || pathFromData.startsWith(".." + sep))
      )
        return null;
      return { id: project.id, name: project.name, root };
    }),
  );
  return candidates.filter((project) => project !== null);
}

export async function prepareCompanionProject(
  projects: IProjectService,
  hostId: string | undefined,
  base: string,
  projectId: string,
) {
  const selected = (await companionProjects(projects, hostId, base)).find(
    (p) => p.id === projectId,
  );
  if (!selected) throw new Error("请选择有主目录的本机项目。");
  const { workspacePath } = await projects.prepareSession({ projectId, hostId });
  if (relative(selected.root, await realpath(workspacePath)) !== "")
    throw new Error("项目主目录已变化，请重新选择。");
  return { projectId, workspacePath };
}

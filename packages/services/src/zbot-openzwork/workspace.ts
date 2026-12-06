import { constants, copyFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import type { IProjectService, VirtualProject } from "#src/project/contract.js";
import type { ZbotProjectPort, ZbotWorkspacePort } from "#src/zbot-openzwork/service.js";

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/** 写入后改名，Hook 读到的总是完整文件。 */
async function writeAtomic(path: string, content: string) {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, content, "utf8");
  await rename(temp, path);
}

/** 资料按非空字段写成 Markdown；全部为空时写空文件，Hook 不注入。 */
export function profileMarkdown(profile: { name: string; role: string; memory: string }): string {
  const lines = [
    profile.name.trim() && `称呼：${profile.name.trim()}`,
    profile.role.trim() && `岗位要求：\n${profile.role.trim()}`,
    profile.memory.trim() && `本人写入的补充记忆：\n${profile.memory.trim()}`,
  ].filter(Boolean);
  return lines.length ? `# 助理资料\n\n${lines.join("\n\n")}\n` : "";
}

/** 专属工作区：每次都确保目录与标记存在；岗位模板只在缺少时写入，之后保留用户编辑。 */
export function createZbotWorkspace(): ZbotWorkspacePort {
  return {
    async writeProfile(workspacePath, profile) {
      const dir = join(normalize(workspacePath), ".zbot");
      await mkdir(dir, { recursive: true });
      await writeAtomic(join(dir, "profile.md"), profileMarkdown(profile));
    },
    async prepare(path, templateRoot, assistantId) {
      const workspace = normalize(path);
      await mkdir(join(workspace, ".zbot"), { recursive: true });
      await writeAtomic(
        join(workspace, ".zbot", "assistant.json"),
        `${JSON.stringify({ assistantId })}\n`,
      );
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

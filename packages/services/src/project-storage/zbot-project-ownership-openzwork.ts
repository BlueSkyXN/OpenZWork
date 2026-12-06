import type { DatabaseSync } from "node:sqlite";
import type { ProjectTaskRef, VirtualProject } from "./repository-contract.js";

/** 由项目仓储在写事务内调用，包含尚未进侧栏的预留会话和已归档的会话。 */
export function isSoleTaskProject(
  db: DatabaseSync,
  project: VirtualProject,
  task: ProjectTaskRef,
  owner = "local",
) {
  if (
    project.deleted ||
    project.hostId !== owner ||
    project.roots.length !== 1 ||
    project.roots[0]?.rootPath !== task.workspacePath
  )
    return false;
  const rows = db
    .prepare(
      "SELECT task_id, workspace_path, workspace_key FROM tasks WHERE project_id=? AND host_id=? LIMIT 2",
    )
    .all(project.id, owner);
  return (
    rows.length === 1 &&
    rows[0]?.task_id === task.taskId &&
    rows[0].workspace_path === task.workspacePath &&
    rows[0].workspace_key === (task.workspaceIdentity?.trim() || task.workspacePath)
  );
}

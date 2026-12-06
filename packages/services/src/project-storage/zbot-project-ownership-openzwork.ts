import type { DatabaseSync } from "node:sqlite";
import type { ProjectTaskRef, VirtualProject } from "./repository-contract.js";

/** 由项目仓储在写事务内调用，包含尚未进侧栏的预留会话、创建中途未落库的空容器和已归档/已删会话。 */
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
  if (rows.length === 0) {
    // 创建中途失败停在 creating 时 tasks 表尚无记录；无其他未移除的小 bot 共用该目录时仍属当前专属容器。
    const hasRoster =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='zbot_companions'")
        .get() !== undefined;
    if (!hasRoster) return true;
    return !db
      .prepare(
        "SELECT 1 FROM zbot_companions WHERE workspace=? AND session<>? AND state<>'removed' LIMIT 1",
      )
      .get(task.workspacePath, task.taskId);
  }
  return (
    rows.length === 1 &&
    rows[0]?.task_id === task.taskId &&
    rows[0].workspace_path === task.workspacePath &&
    rows[0].workspace_key === (task.workspaceIdentity?.trim() || task.workspacePath)
  );
}

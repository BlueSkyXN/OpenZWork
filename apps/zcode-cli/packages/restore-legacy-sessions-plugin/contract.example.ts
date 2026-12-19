import type { LegacySessionRestoreRequest } from "./contract.js";

/** 将用户选择的旧快照恢复到指定离线副本之前，先用同一对目标预演。 */
export function previewRestore(request: LegacySessionRestoreRequest): string[] {
  return [
    "--snapshot",
    request.snapshot,
    "--task-index",
    request.taskIndexPath,
    "--cli-db",
    request.cliDbPath,
    "--dry-run",
  ];
}

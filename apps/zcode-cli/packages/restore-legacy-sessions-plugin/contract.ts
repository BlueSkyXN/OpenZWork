/** 路径按当前进程解析。预演和执行各自校验，不沿用上次预演的结果。 */
export interface LegacySessionRestoreTargets {
  taskIndexPath: string;
  cliDbPath: string;
}

export type LegacySessionRestoreRequest = LegacySessionRestoreTargets & {
  snapshot: string;
  dryRun: boolean;
};

/** 本机 Host 上的一条会话。身份键沿用 `workspaceIdentity?.trim() || workspacePath`。 */
export interface ZbotSessionRef {
  sourceServerId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

import type { AppSessionRef, OperationSnapshot } from "@zcode/session-control/contracts";
import type { ZbotDelegationStatus, ZbotSessionRef } from "#src/zbot-openzwork/contract.js";

/** 引用缺来源时属于当前 Host（session-control 的引用里来源可省略）。 */
export const toRef = (session: AppSessionRef, hostId: string): ZbotSessionRef => ({
  sourceServerId: session.sourceServerId ?? hostId,
  workspacePath: session.workspacePath,
  ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
  sessionId: session.sessionId,
});

export const toAppRef = (session: ZbotSessionRef): AppSessionRef => ({
  kind: "app",
  sourceServerId: session.sourceServerId,
  workspacePath: session.workspacePath,
  ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
  sessionId: session.sessionId,
});

/** 操作快照映射为委托状态；unknown 与 idle 不改变已有状态（不能单独结案）。 */
export function delegationStatusOf(
  snapshot: OperationSnapshot<AppSessionRef>,
): ZbotDelegationStatus | undefined {
  switch (snapshot.status) {
    case "accepted":
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "needs_attention":
      return "needs_attention";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      return undefined;
  }
}

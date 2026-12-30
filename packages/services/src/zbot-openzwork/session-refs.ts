import type {
  AppSessionRef,
  AppTrustedContext,
  CreateSessionResult,
  SendToSessionResult,
  OperationSnapshot,
} from "@zcode/session-control/contracts";
import { COMMAND_QUERY_UNAVAILABLE_REASON } from "@zcode/shared/zcode-protocol-v4";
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

// 账本读取失败或同号重试的内容冲突，只说明本次无法确认原命令，不能据此结案或换号。
export function needsCommandQuery(reason?: string): boolean {
  return reason === COMMAND_QUERY_UNAVAILABLE_REASON || reason === "proto.commandConflict";
}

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
      return needsCommandQuery(snapshot.reason) ? undefined : "failed";
    case "interrupted":
      return "interrupted";
    default:
      return undefined;
  }
}

export interface ZbotCommandEvent {
  context: AppTrustedContext;
  kind: "create" | "send";
  prompt: string;
  result: CreateSessionResult<AppSessionRef> | SendToSessionResult<AppSessionRef>;
}

/** 写命令的目标会话；新建和分叉省略。 */
export interface ZbotCommandTarget {
  sessionId: string;
  sourceServerId?: string;
}

/** 命令准入和回执登记共用同一身份判断。对自己发消息不产生委托或回流。 */
export function targetsOwnSession(
  root: ZbotCommandTarget,
  target: ZbotCommandTarget | undefined,
  hostId: string,
): boolean {
  return (
    target?.sessionId === root.sessionId &&
    (target.sourceServerId ?? hostId) === (root.sourceServerId ?? hostId)
  );
}

import type { AppSessionRef, SessionRow } from "@zcode-dev/plugin-api/sessions";
import type { Operation, WorkItem, WorkStatus } from "./contract.js";

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function sessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(?:sess|session)_[A-Za-z0-9._-]+$/.test(value) &&
    value.length <= 200
  );
}
function readRef(value: unknown): AppSessionRef | undefined {
  if (
    !record(value) ||
    value.kind !== "app" ||
    !sessionId(value.sessionId) ||
    typeof value.workspacePath !== "string" ||
    !value.workspacePath
  )
    return;
  if (value.sourceServerId !== undefined && typeof value.sourceServerId !== "string") return;
  if (value.workspaceIdentity !== undefined && typeof value.workspaceIdentity !== "string") return;
  const project = value.project;
  if (
    project !== undefined &&
    (!record(project) ||
      project.kind !== "app" ||
      typeof project.projectId !== "string" ||
      (project.sourceServerId !== undefined && typeof project.sourceServerId !== "string"))
  )
    return;
  return {
    kind: "app",
    sessionId: value.sessionId,
    workspacePath: value.workspacePath,
    ...(record(project)
      ? {
          project: {
            kind: "app" as const,
            projectId: String(project.projectId),
            ...(typeof project.sourceServerId === "string"
              ? { sourceServerId: project.sourceServerId }
              : {}),
          },
        }
      : {}),
    ...(typeof value.sourceServerId === "string" ? { sourceServerId: value.sourceServerId } : {}),
    ...(typeof value.workspaceIdentity === "string"
      ? { workspaceIdentity: value.workspaceIdentity }
      : {}),
  };
}
export function readOperation(value: unknown): Operation | undefined {
  if (
    !record(value) ||
    typeof value.commandId !== "string" ||
    !value.commandId ||
    value.commandId.length > 200
  )
    return;
  const session = readRef(value.session);
  if (!session || value.sessionId !== session.sessionId) return;
  return { session, sessionId: session.sessionId, commandId: value.commandId };
}
export function operationKey(op: Operation): string {
  return JSON.stringify([
    op.session.sourceServerId ?? "",
    op.session.workspaceIdentity?.trim() || op.session.workspacePath,
    op.sessionId,
    op.commandId,
  ]);
}
export function isClosed(status: WorkStatus): boolean {
  return ["completed", "failed", "interrupted", "rejected"].includes(status);
}
export function readDispatch(row: SessionRow, brain: string): WorkItem | undefined {
  if (
    row.kind !== "toolCall" ||
    !["CreateSession", "SendToSession"].includes(row.toolName) ||
    !["success", "error", "cancelled"].includes(row.status)
  )
    return;
  const title =
    record(row.input) && typeof row.input.prompt === "string"
      ? // 委托长期保留，复制标题前缀，防止 V8 子串持有整份派工正文。
        Buffer.from(row.input.prompt.trim().slice(0, 180)).toString()
      : row.toolName;
  const item: WorkItem = {
    key: "call:" + row.toolCallId,
    callId: row.toolCallId,
    rowId: row.rowId,
    title,
    status: "unknown",
    sequence: 0,
  };
  if (
    row.status === "error" &&
    ["permission_denied", "invalid_input", "session_not_found", "not_found"].includes(
      row.error?.code ?? "",
    )
  )
    return { ...item, status: "rejected" };
  if (row.status !== "success" || !row.output || row.output.truncated) return item;
  let decoded: unknown;
  try {
    decoded = JSON.parse(row.output.text);
  } catch {
    return item;
  }
  if (!record(decoded)) return item;
  // 合法重试沿用宿主回执的请求 ID，新工具行仍属于原委托。
  if (
    record(row.input) &&
    typeof row.input.retryOf === "string" &&
    row.input.retryOf === decoded.requestId
  ) {
    item.callId = row.input.retryOf;
    item.key = "call:" + item.callId;
  }
  const admission = row.toolName === "CreateSession" ? decoded.firstInput : decoded.admission;
  if (admission === "rejected" || decoded.creation === "rejected")
    return { ...item, status: "rejected" };
  if (
    (admission !== "accepted" && !(row.toolName === "SendToSession" && admission === "unknown")) ||
    (row.toolName === "CreateSession" && decoded.creation !== "created")
  )
    return item;
  const op = readOperation(decoded.operation);
  const target = readRef(decoded.session);
  if (
    !op ||
    !target ||
    operationKey({ ...op, session: target, sessionId: target.sessionId }) !== operationKey(op)
  )
    return item;
  if (op.sessionId === brain) return;
  return {
    ...item,
    key: operationKey(op),
    operation: op,
    status:
      admission === "unknown" ? "unknown" : decoded.delivery === "queued" ? "queued" : "accepted",
  };
}
export function updateOperation(item: WorkItem, status: string, attentionId?: string): boolean {
  if (
    isClosed(item.status) ||
    status === "idle" ||
    status === "unknown" ||
    ![
      "unknown",
      "accepted",
      "queued",
      "running",
      "needs_attention",
      "completed",
      "interrupted",
      "failed",
    ].includes(status)
  )
    return false;
  const changedAttention =
    status === "needs_attention" &&
    !!attentionId &&
    !!item.attentionId &&
    attentionId !== item.attentionId;
  if (item.status === status && !changedAttention) {
    if (attentionId) item.attentionId = attentionId;
    return false;
  }
  item.status = status as WorkStatus;
  item.sequence++;
  if (status === "needs_attention" && attentionId) item.attentionId = attentionId;
  else delete item.attentionId;
  return true;
}
export function shouldAnnounce(status: WorkStatus): boolean {
  return status === "needs_attention" || (isClosed(status) && status !== "rejected");
}

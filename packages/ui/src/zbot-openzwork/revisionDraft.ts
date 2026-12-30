import { createStore } from "zustand/vanilla";
import { resolveWorkspaceKey } from "@zcode/shared";
import type { ZbotDelegation, ZbotSessionRef } from "./contract.js";

type RevisionDraft = {
  key: string;
  form: symbol;
  text: string;
  sending: boolean;
  attempt: { id: string; text: string; edited: boolean } | null;
  previous: { id?: string; accepted: boolean } | null;
};

// 工作台停用时会卸载。只在当前工作区实例中保存一份表单，输入时仅通知展开的编辑器。
export const createRevisionDraft = () => createStore<RevisionDraft | null>(() => null);
export type RevisionEditor = ReturnType<typeof createRevisionDraft>;

function sessionKey(ref: ZbotSessionRef) {
  return [ref.sourceServerId, resolveWorkspaceKey(ref), ref.sessionId];
}

export function revisionKey(row: ZbotDelegation, core?: ZbotSessionRef) {
  return JSON.stringify([
    core && sessionKey(core),
    row.assistantId,
    row.id,
    row.commandId,
    row.status === "completed",
    sessionKey(row.target),
  ]);
}

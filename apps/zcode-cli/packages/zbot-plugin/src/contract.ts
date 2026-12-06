import type { AppSessionRef } from "@zcode-dev/plugin-api/sessions";

export interface Delivery {
  text: string;
  files: { name: string; version: string }[];
  nextOffset?: number;
}

export type WorkStatus =
  | "accepted"
  | "queued"
  | "running"
  | "needs_attention"
  | "completed"
  | "failed"
  | "interrupted"
  | "unknown"
  | "rejected";
export interface Operation {
  session: AppSessionRef;
  sessionId: string;
  commandId: string;
}
export interface WorkItem {
  key: string;
  title: string;
  callId: string;
  rowId?: number;
  afterRowId?: number;
  operation?: Operation;
  status: WorkStatus;
  sequence: number;
  attentionId?: string;
  observationUnavailable?: true;
  deliveryPending?: true;
  delivery?: Delivery;
  revisionOf?: string;
}
export interface SendIntent {
  requestId: string;
  text: string;
  model: string;
  brainId: string | null;
  revisionOf?: string;
  revisionPrompt?: string;
}
export interface ReportEvent {
  deliveryRecovered?: true;
  delivery?: { text: string; files: string[] };
  key: string;
  sessionId: string;
  commandId: string;
  status: WorkStatus;
  sequence: number;
}
export interface ReportBatch {
  version?: 2;
  attempt?: "not-sent" | "unconfirmed";
  rejected?: true;
  model?: string;
  requestId: string;
  brainId: string;
  events: ReportEvent[];
}
export interface AssistantState {
  version: 1;
  indexRevision?: number;
  history?: { brainId: string; logEpoch: string; revision: number };
  brainId: string | null;
  pendingInputs: SendIntent[];
  items: WorkItem[];
  events: ReportEvent[];
  reports: ReportBatch[];
  autoCommands: string[];
  companionRunIds?: string[];
  companionHistoryFloor?: { at: number; id: string } | null;
  retiredBrainIds?: string[];
  companionWaiting?: string[];
}
export function newState(): AssistantState {
  return {
    version: 1,
    brainId: null,
    pendingInputs: [],
    items: [],
    events: [],
    reports: [],
    autoCommands: [],
  };
}
/** 只记住已确认失效的核心，同目录普通会话继续执行自己的计划。 */
export function resetBrainState(state: AssistantState) {
  if (state.brainId)
    state.retiredBrainIds = [...new Set([...(state.retiredBrainIds ?? []), state.brainId])];
  Object.assign(state, newState());
  delete state.history;
}
export const REPORT_MARKER = "[Zbot operation update v1]";

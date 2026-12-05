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
export const REPORT_MARKER = "[Zbot operation update v1]";

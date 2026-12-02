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
  delivery?: { text: string; files: string[] };
  key: string;
  sessionId: string;
  commandId: string;
  status: WorkStatus;
  sequence: number;
}
export interface AssistantState {
  version: 1;
  indexRevision?: number;
  history?: { brainId: string; logEpoch: string; revision: number };
  brainId: string | null;
  pending: SendIntent | null;
  items: WorkItem[];
  events: ReportEvent[];
  reporting: {
    version?: 2;
    model?: string;
    requestId: string;
    brainId: string;
    events: ReportEvent[];
  } | null;
  autoCommands: string[];
}
export function newState(): AssistantState {
  return {
    version: 1,
    brainId: null,
    pending: null,
    items: [],
    events: [],
    reporting: null,
    autoCommands: [],
  };
}
export const REPORT_MARKER = "[Zbot operation update v1]";

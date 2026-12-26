import { randomBytes } from "node:crypto";
import {
  CoreErrorType,
  ModelFailureReason,
  SessionEventType as Type,
  type SessionEvent,
  type ModelNetworkStatusEvent,
  type ToolCallStartedPayload,
  type ToolCallResultPayload,
  type ToolCallErrorPayload,
  type TurnCompletePayload,
  type TurnStartedPayload,
} from "@zcode/contracts";
import type { OtelSnapshot } from "@zcode/shared/otel-export/node";

export interface Observation {
  name: "invoke_agent" | "chat" | "execute_tool";
  outcome: "completed" | "error" | "cancelled";
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  end: number;
  duration?: number;
  error?: string;
  attempt?: number;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  firstContent?: number;
  toolCalls?: number;
}

export type Selection = Promise<OtelSnapshot | undefined>;
interface Turn {
  selection: Selection;
  traceId: string;
  spanId: string;
  started: number;
}

const failureReasons = new Set<string>(Object.values(ModelFailureReason));
const MAX_RECENT = 1024;
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.set(key, value);
  if (map.size > MAX_RECENT) map.delete(map.keys().next().value!);
}
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function modelFields(
  p: Extract<ModelNetworkStatusEvent, { type: "model_request_completed" | "model_request_failed" }>,
): Partial<Observation> {
  const reason = p.type === "model_request_failed" ? p.reason : undefined;
  return {
    outcome: !reason ? "completed" : reason === "cancelled" ? "cancelled" : "error",
    error: reason && failureReasons.has(reason) ? reason : undefined,
    model:
      typeof p.modelId === "string" &&
      p.modelId.length <= 128 &&
      /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.:-]*)*$/u.test(p.modelId)
        ? p.modelId
        : undefined,
    attempt: count(p.attempt),
    duration: count(p.durationMs),
    firstContent: p.type === "model_request_completed" ? count(p.timeToFirstContentMs) : undefined,
    input: count(p.usage?.inputTokens),
    output: count(p.usage?.outputTokens),
    reasoning: count(p.usage?.reasoningTokens),
    cacheRead: count(p.usage?.cacheReadTokens),
    cacheWrite: count(p.usage?.cacheWriteTokens),
  };
}

/** 不保存 SessionEvent 或 payload 原对象。子会话也会经父 runtime 的 live sink 扇出。 */
export function createEventObserver(
  select: () => Selection,
  enqueue: (selection: Selection, fact: Observation) => void,
) {
  const turns = new Map<string, Turn>();
  const activities = new Map<string, { turn?: Turn; selection: Selection; started: number }>();
  const seen = new Map<string, true>();
  function duplicate(key: string) {
    if (seen.has(key)) return true;
    remember(seen, key, true);
    return false;
  }
  return (event: SessionEvent) => {
    switch (event.type) {
      case Type.TurnStarted:
      case Type.ModelNetworkStatus:
      case Type.ToolCallStarted:
      case Type.ToolCallResult:
      case Type.ToolCallError:
      case Type.TurnComplete:
      case Type.TurnError:
        break;
      default:
        return;
    }
    const key = JSON.stringify([event.sessionId, event.turnId]);
    const end = event.timestamp.getTime();
    if (!Number.isSafeInteger(end) || end <= 0) return;
    const turn = turns.get(key);
    if (event.type === Type.TurnStarted) {
      if (duplicate("start:" + key)) return;
      const p = event.payload as TurnStartedPayload;
      remember(turns, key, {
        traceId: randomBytes(16).toString("hex"),
        spanId: randomBytes(8).toString("hex"),
        started: count(p.executionStartedAt) ?? end,
        selection: select(),
      });
      return;
    }
    if (event.type === Type.TurnComplete || event.type === Type.TurnError) {
      if (!turn) return;
      turns.delete(key);
      const p = event.payload as TurnCompletePayload;
      const failed = event.type === Type.TurnError || p.resultType?.startsWith("error");
      enqueue(turn.selection, {
        name: "invoke_agent",
        traceId: turn.traceId,
        spanId: turn.spanId,
        end,
        duration: count(p.duration) ?? count(end - turn.started),
        outcome: failed ? "error" : p.resultType === "cancelled" ? "cancelled" : "completed",
        error: failed ? "agent_error" : undefined,
        toolCalls: count(p.toolCallCount),
      });
      return;
    }

    let activityKey: string;
    let startedAt: number | undefined;
    let fields: Partial<Observation> | undefined;
    if (event.type === Type.ModelNetworkStatus) {
      const p = event.payload as ModelNetworkStatusEvent;
      activityKey = JSON.stringify(["model", key, p.requestId, p.attempt]);
      if (p.type === "model_request_started") startedAt = end;
      else if (p.type === "model_request_completed" || p.type === "model_request_failed")
        fields = modelFields(p);
      else return;
    } else {
      const p = event.payload as
        | ToolCallStartedPayload
        | ToolCallResultPayload
        | ToolCallErrorPayload;
      // 父运行时已转发原事件，展示镜像改写了会话、轮次和调用 ID。若再绑定，父轮结束后还会误选新接收端。
      if ("source" in p && p.source === "subagent") return;
      activityKey = JSON.stringify(["tool", key, p.toolCallId]);
      if (event.type === Type.ToolCallStarted) {
        const started = (p as ToolCallStartedPayload).startedAt;
        startedAt = started instanceof Date ? started.getTime() : end;
      } else {
        const result = p as ToolCallResultPayload;
        const failed = event.type === Type.ToolCallError || result.result?.success === false;
        // 执行器也用 ToolCallError 上报取消，按结构化类型区分，避免三类信号都计为工具故障。
        const cancelled =
          event.type === Type.ToolCallError &&
          (p as ToolCallErrorPayload).error?.type === CoreErrorType.ToolCancelled;
        const outcome = cancelled ? "cancelled" : failed ? "error" : "completed";
        fields = {
          outcome,
          error: outcome === "error" ? "tool_error" : undefined,
          duration: count(result.duration),
        };
      }
    }
    // 后台任务可能没有轮次，或者在父轮次结束后才完成。按开始时的目标投递，切换后丢弃旧请求。
    if (startedAt !== undefined) {
      if (!activities.has(activityKey) && !seen.has(activityKey))
        remember(activities, activityKey, {
          turn,
          selection: turn?.selection ?? select(),
          started: startedAt,
        });
      return;
    }
    if (!fields || duplicate(activityKey)) return;
    const activity = activities.get(activityKey);
    activities.delete(activityKey);
    const parent = activity ? activity.turn : turn;
    enqueue(activity?.selection ?? parent?.selection ?? select(), {
      traceId: parent?.traceId ?? randomBytes(16).toString("hex"),
      parentSpanId: parent?.spanId,
      spanId: randomBytes(8).toString("hex"),
      name: event.type === Type.ModelNetworkStatus ? "chat" : "execute_tool",
      outcome: "completed",
      end,
      ...fields,
      duration: fields.duration ?? (activity && count(end - activity.started)),
    });
  };
}

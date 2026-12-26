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
  dropUnbound?: boolean;
}

type ActivityState = "queued" | "admitted" | { started: number };
interface Activity {
  turn?: Turn;
  selection: Selection;
  state: ActivityState;
}

const failureReasons = new Set<string>(Object.values(ModelFailureReason));
const MAX_RECORDS = 1024;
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
  const activities = new Map<string, Activity>();
  const seen = new Set<string>();
  const rejected = new Set<string>();
  let dropUnbound = false;
  function duplicate(key: string) {
    if (seen.has(key)) return true;
    seen.add(key);
    if (seen.size > MAX_RECORDS) seen.delete(seen.values().next().value!);
    return false;
  }
  function reject(key: string, turn?: Turn) {
    // 被拒绝的排队请求可能在空位释放后才开始。保留标识到终态，不能和近期去重键一起滚动淘汰。
    if (rejected.size < MAX_RECORDS) {
      rejected.add(key);
      return;
    }
    // 标识也记不下时，独立事件和该轮未绑定的活动已无法区分新旧。已有绑定及后续新轮次仍可用。
    dropUnbound = true;
    if (turn) turn.dropUnbound = true;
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
    const rejectedTurn = rejected.has(key) || seen.has("rejected:" + key);
    if (event.type === Type.TurnStarted) {
      // 长轮次的开始键可能已滚出去重窗口。活跃绑定只在终态释放，不允许重复开始或新请求覆盖。
      if (turn || rejectedTurn || duplicate("start:" + key)) return;
      if (turns.size >= MAX_RECORDS) return reject(key);
      const p = event.payload as TurnStartedPayload;
      turns.set(key, {
        traceId: randomBytes(16).toString("hex"),
        spanId: randomBytes(8).toString("hex"),
        started: count(p.executionStartedAt) ?? end,
        selection: select(),
      });
      return;
    }
    if (event.type === Type.TurnComplete || event.type === Type.TurnError) {
      if (!turn) {
        if (rejected.delete(key)) duplicate("rejected:" + key);
        return;
      }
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
    let state: ActivityState | undefined;
    let fields: Partial<Observation> | undefined;
    if (event.type === Type.ModelNetworkStatus) {
      const p = event.payload as ModelNetworkStatusEvent;
      activityKey = JSON.stringify(["model", key, p.requestId, p.attempt]);
      if (p.type === "model_request_queued") state = "queued";
      else if (p.type === "model_request_admitted") state = "admitted";
      else if (p.type === "model_request_started") state = { started: end };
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
        state = { started: started instanceof Date ? started.getTime() : end };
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
    const activity = activities.get(activityKey);
    const ambiguous = turn ? turn.dropUnbound : dropUnbound;
    if (state !== undefined) {
      // 排队与执行共用首次绑定的轮次和配置，重复通知不能把已准入或已开始的请求退回排队状态。
      if (activity) {
        if (
          activity.state === "queued" ||
          (activity.state === "admitted" && typeof state === "object")
        )
          activity.state = state;
      } else if (!ambiguous && !seen.has(activityKey) && !rejected.has(activityKey)) {
        if (rejectedTurn || activities.size >= MAX_RECORDS) return reject(activityKey, turn);
        activities.set(activityKey, {
          turn,
          selection: turn?.selection ?? select(),
          state,
        });
      }
      return;
    }
    if (!fields || duplicate(activityKey)) return;
    if (!activity && (rejected.delete(activityKey) || rejectedTurn || ambiguous)) return;
    activities.delete(activityKey);
    // 两种 runner 都把等待准入时的取消报成 failed，流式还带排队耗时。先去重，再排除未发出的请求。
    if (activity?.state === "queued" && fields.outcome === "cancelled") return;
    const parent = activity ? activity.turn : turn;
    enqueue(activity?.selection ?? parent?.selection ?? select(), {
      traceId: parent?.traceId ?? randomBytes(16).toString("hex"),
      parentSpanId: parent?.spanId,
      spanId: randomBytes(8).toString("hex"),
      name: event.type === Type.ModelNetworkStatus ? "chat" : "execute_tool",
      outcome: "completed",
      end,
      ...fields,
      duration:
        fields.duration ??
        (typeof activity?.state === "object" ? count(end - activity.state.started) : undefined),
    });
  };
}

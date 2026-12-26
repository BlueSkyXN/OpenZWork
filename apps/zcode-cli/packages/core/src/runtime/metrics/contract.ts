import type { ModelNetworkStatusEvent, ModelUsage } from "@zcode/contracts";
import {
  mergeMetrics,
  metricsUsageSchema,
  type ConversationMetrics,
} from "@zcode/shared/conversation-metrics";

/** 一次逻辑 model step 的有界摘要；不含旁路，不保留 prompt、headers 或响应正文。 */
export function buildModelStepMetrics(
  events: readonly ModelNetworkStatusEvent[],
  querySource: string,
  status: "completed" | "error" | "cancelled",
  fallbackUsage?: ModelUsage,
): ConversationMetrics {
  const attempts = new Map<string, "queued" | "admitted" | "settled">();
  let sawTerminal = false;
  let summary: ConversationMetrics = { requestCount: 0, failureCount: 0, unknownUsageCount: 0 };
  for (const event of events) {
    if (event.querySource !== undefined && event.querySource !== querySource) continue;
    const key = `${event.requestId}:${event.attempt}`;
    const state = attempts.get(key);
    if (state === "settled") continue;
    if (event.type === "model_request_queued" && !state) attempts.set(key, "queued");
    if (event.type === "model_request_admitted" || event.type === "model_request_started")
      attempts.set(key, "admitted");
    if (event.type !== "model_request_completed" && event.type !== "model_request_failed") continue;

    // 两种 runner 都把等待准入时的取消报成失败。先结算去重，避免唯一的取消终态被兜底补成一次请求。
    attempts.set(key, "settled");
    sawTerminal = true;
    if (state === "queued" && event.type === "model_request_failed" && event.reason === "cancelled")
      continue;
    const completed = event.type === "model_request_completed";
    const usage = metricsUsageSchema.safeParse(event.usage);
    summary = mergeMetrics(summary, {
      requestCount: 1,
      failureCount: completed ? 0 : 1,
      unknownUsageCount: usage.success ? 0 : 1,
      ...(usage.success
        ? { usage: usage.data, ...(!completed ? { failedUsage: usage.data } : {}) }
        : {}),
      latest: {
        status: completed ? "completed" : "failed",
        ...(validDuration(event.durationMs) ? { durationMs: event.durationMs } : {}),
        ...(completed && validDuration(event.timeToFirstContentMs)
          ? { timeToFirstContentMs: event.timeToFirstContentMs }
          : {}),
        ...(completed && validDuration(event.timeToFirstTextMs)
          ? { timeToFirstTextMs: event.timeToFirstTextMs }
          : {}),
        ...(usage.success ? { outputTokens: usage.data.outputTokens } : {}),
      },
    });
  }
  if (sawTerminal) return summary;
  const usage = metricsUsageSchema.safeParse(fallbackUsage);
  return {
    requestCount: 1,
    failureCount: status === "completed" ? 0 : 1,
    unknownUsageCount: usage.success ? 0 : 1,
    ...(usage.success
      ? { usage: usage.data, ...(status !== "completed" ? { failedUsage: usage.data } : {}) }
      : {}),
    latest: { status: status === "completed" ? "completed" : "failed" },
  };
}
function validDuration(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

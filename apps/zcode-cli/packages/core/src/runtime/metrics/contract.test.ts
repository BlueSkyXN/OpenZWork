import { describe, expect, it } from "vitest";
import type { ModelNetworkStatusEvent } from "@zcode/contracts";
import { buildModelStepMetrics } from "./contract.js";
const event = (fields: Record<string, unknown>) =>
  ({ requestId: "r1", attempt: 1, querySource: "main_turn", ...fields }) as ModelNetworkStatusEvent;
describe("模型步骤结算", () => {
  it("工作流排队取消不算请求，重复终态、旁路开始和兜底都不能把它加回来", () => {
    const queued = event({ type: "model_request_queued", querySource: "workflow_child" });
    const cancelled = event({
      ...queued,
      type: "model_request_failed",
      reason: "cancelled",
      durationMs: 123,
    });
    const summary = buildModelStepMetrics(
      [
        queued,
        event({ type: "model_request_started" }),
        event({ ...queued, type: "model_request_started", attempt: 2 }),
        cancelled,
        cancelled,
      ],
      "workflow_child",
      "cancelled",
    );
    expect(summary).toEqual({ requestCount: 0, failureCount: 0, unknownUsageCount: 0 });
  });

  it.each(["model_request_admitted", "model_request_started"])(
    "%s 后取消仍计入失败，迟到的排队事件不能重置状态",
    (type) => {
      const queued = event({ type: "model_request_queued" });
      const usage = { inputTokens: 4, outputTokens: 1 };
      const cancelled = event({ type: "model_request_failed", reason: "cancelled", usage });
      const summary = buildModelStepMetrics(
        [queued, event({ type }), queued, cancelled, cancelled],
        "main_turn",
        "cancelled",
      );
      expect(summary).toMatchObject({
        requestCount: 1,
        failureCount: 1,
        unknownUsageCount: 0,
        usage,
        failedUsage: usage,
        latest: { status: "failed" },
      });
    },
  );

  it("排队状态按请求和尝试隔离，保留普通失败、成功重试及无排队证据的直接取消", () => {
    const queued = event({ type: "model_request_queued" });
    const cancelled = event({ type: "model_request_failed", reason: "cancelled" });
    const summary = buildModelStepMetrics(
      [
        queued,
        event({ ...cancelled, reason: "server_error" }),
        event({
          type: "model_request_completed",
          attempt: 2,
          usage: { inputTokens: 6, outputTokens: 2 },
        }),
        event({ ...queued, attempt: 3 }),
        event({ ...cancelled, attempt: 3 }),
        event({ ...cancelled, requestId: "r2", attempt: 3 }),
      ],
      "main_turn",
      "cancelled",
    );
    expect(summary).toMatchObject({
      requestCount: 3,
      failureCount: 2,
      unknownUsageCount: 2,
      usage: { inputTokens: 6, outputTokens: 2 },
      latest: { status: "failed" },
    });
  });

  it("按 requestId + attempt 去重，失败用量独立保留，排除旁路", () => {
    const failed = event({
      type: "model_request_failed",
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    const complete = event({
      type: "model_request_completed",
      requestId: "r2",
      attempt: 2,
      durationMs: 2000,
      timeToFirstContentMs: 500,
      timeToFirstTextMs: 700,
      usage: { inputTokens: 100, outputTokens: 30 },
    });
    const summary = buildModelStepMetrics(
      [
        failed,
        failed,
        complete,
        event({ ...complete, requestId: "title", querySource: "session_title" }),
      ],
      "main_turn",
      "completed",
      { inputTokens: 100, outputTokens: 30 },
    );
    expect(summary.requestCount).toBe(2);
    expect(summary.failureCount).toBe(1);
    expect(summary.usage).toEqual({ inputTokens: 110, outputTokens: 32 });
    expect(summary.failedUsage).toEqual({ inputTokens: 10, outputTokens: 2 });
    expect(summary.latest?.timeToFirstTextMs).toBe(700);
  });
  it("供应商未上报不补零；无网络观测时保留真实 result usage", () => {
    expect(buildModelStepMetrics([], "main_turn", "cancelled")).toEqual({
      requestCount: 1,
      failureCount: 1,
      unknownUsageCount: 1,
      latest: { status: "failed" },
    });
    expect(
      buildModelStepMetrics([], "main_turn", "completed", { inputTokens: 0, outputTokens: 0 })
        .usage,
    ).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

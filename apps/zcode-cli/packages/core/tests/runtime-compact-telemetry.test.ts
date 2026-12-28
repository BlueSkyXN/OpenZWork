import { describe, expect, it, vi } from "vitest";
import { createTestModelSelection } from "./test-model-selection.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  CompactPhase,
  CompactReason,
  CompactTimelineStatus,
  CompactTrigger,
  SessionEventType,
  createRootTraceContext,
  createSessionId,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory, createTestRuntimeModel } from "./test-runtime-model.js";

// OpenZWork(OZ-D001)：WP-05 移除了上游 span。直接检查压缩入参、会话事件和重试上下文。
describe("AgentRuntime compact without upstream telemetry", () => {
  it("Reactive Compact 复用 overflow 路径的当前占用和策略窗口", async () => {
    const eventStore = createTestSessionEventStore();
    const sessionId = createSessionId("runtime-reactive-compact-telemetry");
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        modelSelection: createTestModelSelection("test/model-a"),
        modelStreaming: "off",
        systemPrompt: "You are a reactive compact telemetry test agent.",
      },
      { eventStore },
    );
    const runtimeInternals = runtime as unknown as AgentRuntimeInternal;
    const compact = vi.spyOn(runtimeInternals, "compactActiveConversation");
    runtimeInternals.messageHistory.addUser("first reactive telemetry round");
    runtimeInternals.messageHistory.addAssistant("first response");
    runtimeInternals.messageHistory.addUser("second reactive telemetry round");
    runtimeInternals.messageHistory.addAssistant(
      "second response",
      undefined,
      undefined,
      undefined,
      {
        cache: { read: 0, write: 0 },
        input: 10_002,
        output: 10,
        reasoning: 0,
        total: 10_012,
      },
    );
    const activeEntries = runtimeInternals.messageHistory.toRuntimeEntries();
    const turnRequestState = { entries: activeEntries, outputTokenContinuationCount: 0 };
    // 超窗重试复用当前模型。给它返回有效摘要才能覆盖提交和后续请求的历史替换。
    const generateText = vi.fn(async () => ({
      finishReason: "stop",
      text: "<summary>Reactive compact telemetry summary.</summary>",
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    }));

    const outcome = await runtimeInternals.reactiveCompactAfterContextExceeded(
      new Error("provider context overflow"),
      createRootTraceContext({ sessionId }),
      [],
      undefined,
      {
        activeEntries,
        modelStepIndex: 0,
        model: createTestRuntimeModel({
          contextWindow: 128_000,
          generateText,
          modelId: "model-a",
          providerId: "test",
        }),
        rapidRefillCount: 0,
        turnRequestState,
      },
    );

    expect(compact).toHaveBeenCalledTimes(1);
    const options = compact.mock.calls[0]![3];
    expect(options).toMatchObject({
      phase: CompactPhase.Reactive,
      trigger: CompactTrigger.Reactive,
      compactReason: CompactReason.ProviderOverflow,
      compactContextTelemetry: {
        policyContextWindowTokens: 128_000,
        tokenSource: "provider_usage",
        inputTokens: 10_012,
      },
    });
    expect(options?.compactContextTelemetry?.thresholdTokens).toBeUndefined();
    expect(outcome).toBe("compacted");
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(await eventStore.getEvents(sessionId)).toMatchObject([
      { type: SessionEventType.CompactStarted, payload: { status: CompactTimelineStatus.Started } },
      { type: SessionEventType.ModelRequest },
      { type: SessionEventType.ModelComplete },
      {
        type: SessionEventType.CompactBoundary,
        payload: {
          trigger: CompactTrigger.Reactive,
          summarySource: "model",
          summarizedMessageCount: 3,
          keptMessageCount: 1,
        },
      },
      { type: SessionEventType.CompactCompleted, payload: { status: CompactTimelineStatus.Completed } },
    ]);
    const retryContent = turnRequestState.entries.flatMap((entry) =>
      entry.kind === "attachment" ? [] : [entry.message.content],
    );
    expect(retryContent).toContainEqual(expect.stringContaining("Reactive compact telemetry summary."));
    expect(retryContent).toContain("second response");
    expect(retryContent).not.toContain("first reactive telemetry round");
  });

  it.each([CompactTrigger.Manual, CompactTrigger.Partial, CompactTrigger.SessionMemory])(
    "%s Compact 遇到空历史只记录跳过，不调用摘要模型",
    async (trigger) => {
      const sessionId = createSessionId(`runtime-${trigger}-compact-telemetry`);
      const eventStore = createTestSessionEventStore();
      const generateText = vi.fn(async () => {
        throw new Error("Compact model should not run for an empty conversation");
      });
      const runtime = createTestAgentRuntime(
        sessionId,
        { modelStreaming: "off" },
        {
          eventStore,
          modelFactory: createTestModelFactory({ generateText, properties: { contextWindow: 128_000 } }),
        },
      );
      const runtimeInternals = runtime as unknown as AgentRuntimeInternal;

      const result = await runtimeInternals.compactActiveConversation(
        undefined,
        createRootTraceContext({ sessionId }),
        [],
        { trigger },
      );

      expect(result).toMatchObject({ outcome: "skipped", entries: [], tokenCount: 0 });
      expect(generateText).not.toHaveBeenCalled();
      expect(await eventStore.getEvents(sessionId)).toMatchObject([
        {
          type: SessionEventType.CompactCompleted,
          payload: { trigger, phase: CompactPhase.StandaloneTurn, status: CompactTimelineStatus.Skipped },
        },
      ]);
    },
  );
});

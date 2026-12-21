// OZ-F016：后台记忆与上下文压缩使用 Host 指定的模型和思考强度（docs/specs/auxiliary-models-openzwork.md）。
import { describe, expect, it, vi } from "vitest";
import {
  CompactTrigger,
  ModelErrorCode,
  createModelId,
  createModelProviderId,
  createRootTraceContext,
  createSessionId,
  type ModelSelection,
} from "@zcode/contracts";
import { auxiliaryModelOptions } from "../src/model/auxiliary-model-options.js";
import { configuredAuxiliaryModel } from "../src/runtime/helpers/auxiliary-models-openzwork.js";
import { captureProjectMemoryAgentContext } from "../src/runtime/helpers/project-memory-agent.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { AgentRuntimeConfig } from "../src/runtime/types.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const LEVELS = ["low", "medium", "high"] as const;
const selection = (modelId: string, reasoningLevel?: string): ModelSelection => ({
  providerId: createModelProviderId("test"),
  modelId: createModelId(modelId),
  ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
});

function runtimeWith(
  auxiliaryModels: AgentRuntimeConfig["auxiliaryModels"],
  options: { failModel?: string; trigger?: "auto" | "reactive" } = {},
) {
  const calls: Array<{ modelId: string; reasoningLevel?: string; operation?: string }> = [];
  const warn = vi.fn();
  let steps = 0;
  const sessionId = createSessionId("auxiliary-models");
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: "yolo",
      modelSelection: selection("session-model", "high"),
      workingDirectory: "/workspace/aux",
      titleGeneration: { enabled: false },
      ...(options.trigger === "auto"
        ? { compact: { bufferTokens: 10, contextWindow: 120, summaryReserveTokens: 0 } }
        : {}),
      ...(auxiliaryModels ? { auxiliaryModels } : {}),
    },
    {
      eventStore: createTestSessionEventStore(),
      logger: (() => {
        const logger: Record<string, unknown> = {
          warn,
          info: vi.fn(),
          debug: vi.fn(),
          error: vi.fn(),
        };
        logger.child = () => logger;
        return logger;
      })() as never,
      modelFactory: createTestModelFactory({
        reasoningLevels: LEVELS,
        onCreate(input) {
          if (input.selection.modelId === options.failModel) throw new Error("model removed");
        },
        async generateText(_request, observation) {
          calls.push({
            modelId: String(observation.model.modelId),
            ...(observation.model.options.reasoningLevel
              ? { reasoningLevel: observation.model.options.reasoningLevel }
              : {}),
            ...(observation.invocationContext?.modelCall?.operation
              ? { operation: observation.invocationContext.modelCall.operation }
              : {}),
          });
          if (observation.invocationContext?.modelCall?.operation === "agent_step") {
            steps++;
            if (options.trigger === "reactive" && steps === 3)
              throw Object.assign(new Error("context window exceeded"), {
                code: ModelErrorCode.ModelContextExceeded,
              });
            if (options.trigger === "auto" && steps === 2)
              return {
                finishReason: "length",
                text: "A",
                usage: { inputTokens: 115, outputTokens: 1, totalTokens: 116 },
              } as never;
          }
          return {
            text: "summary",
            finishReason: "stop",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          } as never;
        },
      }),
    },
  );
  return { runtime: runtime as unknown as AgentRuntimeInternal, calls, warn, sessionId };
}

describe("后台记忆与上下文压缩的模型", () => {
  it("未指定或指定为会话模型时沿用原模型", () => {
    expect(configuredAuxiliaryModel(runtimeWith(undefined).runtime, "memory")).toBeUndefined();
    const { runtime } = runtimeWith({ memory: null, compaction: null });
    expect(configuredAuxiliaryModel(runtime, "memory")).toBeUndefined();
    expect(configuredAuxiliaryModel(runtime, "compaction")).toBeUndefined();
  });

  it("记忆智能体使用指定的模型和思考强度，非法档位按最低档", () => {
    const { runtime } = runtimeWith({ memory: selection("memory-model", "medium") });
    const turnModel = configuredAuxiliaryModel(
      runtimeWith({ memory: selection("session-model") }).runtime,
      "memory",
    )!.model;
    const context = captureProjectMemoryAgentContext(runtime, {
      memoryRoot: "/memory",
      model: turnModel,
      operation: "project_memory_extract",
      traceContext: createRootTraceContext({ sessionId: createSessionId("memory") }),
    });
    expect(String(context.model.modelId)).toBe("memory-model");
    expect(context.reasoningLevel).toBe("medium");
    expect(auxiliaryModelOptions(context.model, context.reasoningLevel).reasoningLevel).toBe(
      "medium",
    );
    expect(auxiliaryModelOptions(context.model, "extreme").reasoningLevel).toBe("low");
    expect(auxiliaryModelOptions(context.model).reasoningLevel).toBe("low");

    const invalid = runtimeWith({ memory: selection("memory-model", "extreme") }).runtime;
    expect(configuredAuxiliaryModel(invalid, "memory")?.reasoningLevel).toBeUndefined();
  });

  it("指定的模型无法创建时回退会话模型并记录原因", () => {
    const { runtime, warn } = runtimeWith(
      { compaction: selection("removed-model") },
      { failModel: "removed-model" },
    );
    expect(configuredAuxiliaryModel(runtime, "compaction")).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "Auxiliary model unavailable; using the session model",
      expect.objectContaining({ purpose: "compaction", modelId: "removed-model" }),
    );
  });

  it.each(["manual", "auto", "reactive"] as const)(
    "AM-03 %s 经真实回合入口选用摘要模型，续写仍用原模型",
    async (trigger) => {
      const { runtime, calls } = runtimeWith(
        { compaction: selection("compaction-model", "low") },
        trigger === "manual" ? {} : { trigger },
      );
      const agent = runtime as unknown as { executeTurn(input: string): Promise<unknown> };
      await agent.executeTurn("first");
      await agent.executeTurn("second");
      if (trigger === "manual") await agent.executeTurn("/compact");
      if (trigger !== "auto") await agent.executeTurn("continue");
      expect(calls.filter((call) => call.operation === "context_compaction")).toEqual([
        { operation: "context_compaction", modelId: "compaction-model", reasoningLevel: "low" },
      ]);
      expect(calls.at(-1)).toMatchObject({ modelId: "session-model", reasoningLevel: "high" });
    },
  );

  it("上下文压缩请求使用指定的模型与思考强度；未指定时用会话模型", async () => {
    for (const [config, expected] of [
      [
        { compaction: selection("compaction-model", "low") },
        { modelId: "compaction-model", reasoningLevel: "low" },
      ],
      [{ compaction: null }, { modelId: "session-model", reasoningLevel: "high" }],
    ] as const) {
      const { runtime, calls, sessionId } = runtimeWith(config);
      const agent = runtime as unknown as { executeTurn(input: string): Promise<unknown> };
      await agent.executeTurn("first");
      await agent.executeTurn("second");
      const compacted = await runtime.compactActiveConversation(
        undefined,
        createRootTraceContext({ sessionId }),
        [],
        { trigger: CompactTrigger.Manual },
      );
      expect(compacted.outcome).toBe("compacted");
      expect(calls.find((call) => call.operation === "context_compaction")).toMatchObject(expected);
    }
  });
});

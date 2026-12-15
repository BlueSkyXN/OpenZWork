import { describe, expect, it } from "vitest";
import { createSessionId, SESSION_ENTRY_PROMPT_SNAPSHOT, SessionEventType, type SessionEntryInfo, type TurnInputIntentMetadata } from "@zcode/contracts";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestModelSelection } from "./test-model-selection.js";
import { acceptSubmissionModelSelection } from "../src/runtime/methods/turn-model.js";

function intent(sequence: number, model: string): TurnInputIntentMetadata {
  return {
    sourceCommandId: `input-${sequence}`,
    queueItemId: `input-${sequence}`,
    clientId: "test",
    kind: "sendText",
    admissionSeq: sequence,
    admittedAt: sequence,
    requestedDelivery: "queue",
    admittedDelivery: "queue",
    modelSelection: createTestModelSelection(`provider/${model}`),
  };
}

describe("Session selection admission", () => {
  it("接受排队输入立即更新续跑选择，旧输入执行仍用自己的选择且不覆盖新选择", async () => {
    const requests: string[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("selection-admission"),
      {
        modelSelection: createTestModelSelection("provider/initial"),
        workingDirectory: "/workspace",
        titleGeneration: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            requests.push(String(observation.model.modelId));
            return {
              finishReason: "stop",
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    const first = intent(1, "first");
    const second = intent(2, "second");
    await runtime.enqueueDeferredInput({ input: "first", intent: first });
    expect(runtime.getSessionModelSelection()).toEqual(first.modelSelection);
    await runtime.enqueueDeferredInput({ input: "second", intent: second });
    expect(runtime.getSessionModelSelection()).toEqual(second.modelSelection);
    await runtime.executeTurn("consume first", undefined, { intent: first });
    expect(requests[0]).toBe("first");
    expect(runtime.getSessionModelSelection()).toEqual(second.modelSelection);
  });

  it("扩展排队输入使用自己的模型，后续普通输入沿用常驻选择", async () => {
    // OW-P065：临时选择不能作为 ModelSelected 广播给正在跟随会话的输入框。
    const sessionId = createSessionId("extension-selection");
    const initial = createTestModelSelection("provider/initial");
    const eventStore = createTestSessionEventStore();
    const requests: string[] = [];
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        modelSelection: initial,
        workingDirectory: "/workspace",
        titleGeneration: { enabled: false },
      },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            requests.push(String(observation.model.modelId));
            return {
              finishReason: "stop",
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    const external: TurnInputIntentMetadata = {
      ...intent(1, "temporary"),
      source: { kind: "extension", pluginId: "fixture" },
    };
    await runtime.enqueueDeferredInput({ input: "queued", intent: external });
    expect(runtime.getSessionModelSelection()).toEqual(initial);
    await runtime.executeTurn("consume", undefined, { intent: external });
    expect(runtime.getSessionModelSelection()).toEqual(initial);
    expect(await eventStore.getEvents(sessionId)).not.toContainEqual(
      expect.objectContaining({ type: SessionEventType.ModelSelected }),
    );
    await runtime.executeTurn("ordinary");
    expect(requests).toEqual(["temporary", "initial"]);
  });

  // OW-P065：排队恢复后只有扩展来源和 intent，没有运行时 modelExecution。
  it("扩展轮中插话只更新下一轮选型，本轮仍应用插话的权限和 Plan", async () => {
    const requests: string[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("extension-guide"),
      {
        mode: "build",
        planEnabled: false,
        modelSelection: createTestModelSelection("provider/initial"),
        workingDirectory: "/workspace",
        titleGeneration: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            requests.push(String(observation.model.modelId));
            if (requests.length === 1)
              await runtime.steerTurn({
                expectedTurnId: runtime.getActiveTurnInfo()?.turnId,
                input: "guide",
                delivery: "guide",
                intent: {
                  ...intent(2, "guide"),
                  requestedDelivery: "guide",
                  admittedDelivery: "guide",
                  mode: "yolo",
                  planEnabled: true,
                },
              });
            return { text: "done", finishReason: "stop", usage: {} };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("external", undefined, {
        intent: { ...intent(1, "temporary"), source: { kind: "extension", pluginId: "fixture" } },
      });
      expect(requests).toEqual(["temporary", "temporary"]);
      expect(runtime.getMode()).toBe("yolo");
      expect(runtime.getPlanEnabled()).toBe(true);
      expect(runtime.getSessionModelSelection()).toEqual(createTestModelSelection("provider/guide"));
      await runtime.executeTurn("ordinary");
      expect(requests).toEqual(["temporary", "temporary", "guide"]);
    } finally {
      runtime.beginShutdown();
    }
  });

  // OW-P065：快照只比较模型身份，不能凭相同的 provider/model 把扩展轮当作常驻请求。
  it("扩展只改推理档位时，主会话的首次提示词快照仍由普通轮记录", async () => {
    const snapshots: SessionEntryInfo[] = [];
    const levels: string[] = [];
    const store = {
      ...createRecordingMessageStore(),
      async saveSessionEntry(entry: SessionEntryInfo) {
        if (entry.type === SESSION_ENTRY_PROMPT_SNAPSHOT) snapshots.push(entry);
      },
    };
    const runtime = createTestAgentRuntime(
      createSessionId("extension-prompt-snapshot"),
      {
        modelSelection: createTestModelSelection("provider/same", { reasoningLevel: "high" }),
        workingDirectory: "/workspace",
        titleGeneration: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: store as never,
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            levels.push(String(observation.model.options.reasoningLevel));
            return { text: "done", finishReason: "stop", usage: {} };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("external", undefined, {
        intent: {
          ...intent(1, "same"),
          modelSelection: createTestModelSelection("provider/same", { reasoningLevel: "low" }),
          source: { kind: "extension", pluginId: "fixture" },
        },
      });
      expect(snapshots).toHaveLength(0);
      await runtime.executeTurn("ordinary");
      expect(levels).toEqual(["low", "high"]);
      expect(snapshots).toHaveLength(1);
    } finally {
      runtime.beginShutdown();
    }
  });

  it("拒绝的排队输入不接管续跑选择", async () => {
    const initial = createTestModelSelection("provider/initial");
    const runtime = createTestAgentRuntime(
      createSessionId("selection-rejected"),
      { modelSelection: initial },
      { eventStore: createTestSessionEventStore() },
    );
    const result = await runtime.enqueueDeferredInput({ input: "", intent: intent(1, "rejected") });
    expect(result.kind).toBe("rejected");
    expect(runtime.getSessionModelSelection()).toEqual(initial);
  });
});

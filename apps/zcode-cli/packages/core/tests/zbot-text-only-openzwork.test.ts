import { expect, it, vi } from "vitest";
import {
  createSessionId,
  SessionEventType,
  type ModelRequest,
  type SessionStorePort,
  type TurnInputIntentMetadata,
} from "@zcode/contracts";
import { createToolRegistry } from "../src/tool/registry.js";
import {
  createRecordingMessageStore,
  registerReadOnlyTool,
} from "./runtime-output-token-continuation-test-helpers.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const report: TurnInputIntentMetadata = {
  source: { kind: "extension", pluginId: "zbot@zcode-plugins-official", textOnly: true },
  sourceCommandId: "report",
  queueItemId: "queued-report",
  clientId: "extension",
  kind: "sendText",
  admissionSeq: 1,
  admittedAt: 1,
  requestedDelivery: "queue",
  admittedDelivery: "queue",
};
const call = { id: "local-call", name: "ReadExample", input: {} };
function fixture(streaming: "on" | "off", summary: string, duringReport?: () => Promise<void>) {
  const id = createSessionId("zbot-model-boundary");
  const events = createTestSessionEventStore();
  const store = { ...createRecordingMessageStore(), getProjectPermission: async () => null };
  const tools = createToolRegistry();
  registerReadOnlyTool(tools, call.name, "example");
  const handler = vi.spyOn(tools.get(call.name)!, "handler");
  const requests: ModelRequest[] = [];
  const modelFactory = createTestModelFactory({
    async generateText(request) {
      requests.push(request);
      if (requests.length === 1) await duringReport?.();
      if (requests.length > 2) return { text: "done", finishReason: "stop", usage: {} };
      return {
        text: requests.length === 1 ? summary : "",
        toolCalls: [call],
        finishReason: "tool-calls",
        usage: { outputTokens: 4 },
      };
    },
    async *streamText(request) {
      requests.push(request);
      if (requests.length > 2) {
        yield { type: "text_delta", text: "done" };
        yield { type: "finish", finishReason: "stop", usage: {} };
        return;
      }
      if (requests.length === 1) {
        if (summary) yield { type: "text_delta", text: summary };
        await duringReport?.();
        yield { type: "tool_input_start", id: call.id, toolName: call.name };
        yield { type: "tool_input_delta", id: call.id, delta: "{}" };
        yield { type: "tool_input_end", id: call.id };
        yield {
          type: "tool_call",
          toolCall: { id: "provider", name: "analyze_image", input: {}, providerExecuted: true },
        };
        yield {
          type: "provider_tool_result",
          toolCallId: "provider",
          toolName: "analyze_image",
          output: "fixture",
          isError: false,
        };
      }
      yield { type: "tool_call", toolCall: call };
      yield { type: "finish", finishReason: "tool-calls", usage: { outputTokens: 4 } };
    },
  });
  const runtime = createTestAgentRuntime(
    id,
    { mode: "yolo", modelStreaming: streaming, titleGeneration: { enabled: false } },
    {
      eventStore: events,
      sessionStore: store as unknown as SessionStorePort,
      toolRegistry: tools,
      modelFactory,
    },
  );
  return { runtime, handler, requests, store, events, id };
}

it.each(["on", "off"] as const)(
  "自动汇报只投影文字，本人接着能使用工具（流式 %s）",
  async (streaming) => {
    const f = fixture(streaming, "两项已完成");
    expect((await f.runtime.executeTurn("汇报进展", undefined, { intent: report })).response).toBe(
      "两项已完成",
    );
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ tools: [], toolSearchEnabled: false });
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.store.savedParts.filter((part) => part.type === "tool")).toEqual([]);
    const kinds = (await f.events.getEvents(f.id))
      .filter((e) => e.type === SessionEventType.ModelStreaming)
      .map((e) => (e.payload as { kind: string }).kind);
    expect(kinds.filter((kind) => kind.startsWith("tool"))).toEqual([]);
    expect((await f.runtime.executeTurn("读示例")).response).toBe("done");
    expect(f.requests[1]?.tools?.map((tool) => tool.name)).toContain(call.name);
    expect(f.handler).toHaveBeenCalledOnce();
  },
);
it.each(["on", "off"] as const)(
  "只有工具没有汇报正文时返回模型错误（流式 %s）",
  async (streaming) => {
    const f = fixture(streaming, "");
    await expect(
      f.runtime.executeTurn("汇报进展", undefined, { intent: report }),
    ).rejects.toMatchObject({
      message: "The model returned no text for the progress report.",
    });
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.store.savedParts.filter((part) => part.type === "tool")).toEqual([]);
  },
);

it.each(["on", "off"] as const)(
  "汇报中途的 guide 在下一轮获得本人工具（流式 %s）",
  async (streaming) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = fixture(streaming, "汇报完成", () => {
      entered.resolve();
      return release.promise;
    });
    const reporting = f.runtime.executeTurn("汇报", undefined, { intent: report });
    await entered.promise;
    try {
      await f.runtime.admitPrompt("读示例", undefined, {
        queueDelivery: "guide",
        intent: { kind: "sendText", sourceCommandId: "user-guide", requestedDelivery: "guide" },
      });
    } finally {
      release.resolve();
    }
    const summary = await reporting;
    expect(summary.response).toBe("汇报完成");
    expect(f.requests).toHaveLength(1);
    expect(f.handler).not.toHaveBeenCalled();
    const [queued] = summary.projection.pendingSteerInputs;
    expect(queued).toMatchObject({
      input: "读示例",
      intent: { sourceCommandId: "user-guide", admittedDelivery: "queue" },
    });
    const next = await f.runtime.executeTurn(queued!.input, undefined, { intent: queued!.intent });
    expect(next.turnId).not.toBe(summary.turnId);
    expect(f.requests[1]?.tools?.map((tool) => tool.name)).toContain(call.name);
    expect(f.handler).toHaveBeenCalledOnce();
  },
);

import { expect, it, vi } from "vitest";
import {
  CoreErrorType,
  createSessionId,
  SessionEventType,
  type ModelRequest,
  type SessionStorePort,
  type TurnInputIntentMetadata,
} from "@zcode/contracts";
import { SessionControlError, type AppSessionControl } from "@zcode/session-control/contracts";
import { createToolRegistry } from "../src/tool/registry.js";
import { sessionControlToolsByKind } from "../src/tool/session-control/index.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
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

it("CreateSession 与 SendToSession 的前置拒绝映射为终态错误码，连接中断与输出异常保持未定态", async () => {
  const rootSession = {
    kind: "app" as const,
    sourceServerId: "local",
    workspacePath: "/workspace",
    sessionId: "sess_caller",
  };
  const createSession = vi.fn();
  const sendToSession = vi.fn();
  const context: ToolExecutionContext = {
    toolCallId: "toolu_dispatch",
    traceId: "trace-dispatch" as never,
    sessionId: "sess_caller" as never,
    runtimeScope: "main",
    abortSignal: new AbortController().signal,
    workingDirectory: "/workspace",
    workspaceRoot: "/workspace",
    sessionControl: {
      kind: "app",
      control: { createSession, sendToSession } as unknown as AppSessionControl,
      context: () => ({ callerId: "caller", rootSession, allowedScopes: [] }),
    },
  };
  const createTool = sessionControlToolsByKind.app.find((t) => t.metadata.name === "CreateSession")!;
  const sendTool = sessionControlToolsByKind.app.find((t) => t.metadata.name === "SendToSession")!;
  const project = { kind: "app" as const, projectId: "proj_1", sourceServerId: "local" };

  // 1. 入参校验未通过（未进入端口）→ invalid_input
  await expect(createTool.handler({ project, prompt: "   " }, context)).rejects.toMatchObject({
    type: CoreErrorType.InvalidInput,
  });
  expect(createSession).not.toHaveBeenCalled();

  // 2. 宿主明确权限/不存在拒绝（forbidden）→ permission_denied
  createSession.mockRejectedValueOnce(new SessionControlError("forbidden", "Project is unavailable"));
  await expect(createTool.handler({ project, prompt: "建会话" }, context)).rejects.toMatchObject({
    type: CoreErrorType.PermissionDenied,
    message: "Project is unavailable",
  });
  sendToSession.mockRejectedValueOnce(
    new SessionControlError("forbidden", "Target is outside the trusted scope"),
  );
  await expect(
    sendTool.handler({ sessionId: "sess_missing", prompt: "继续" }, context),
  ).rejects.toMatchObject({
    type: CoreErrorType.PermissionDenied,
    message: "Target is outside the trusted scope",
  });

  // 3. 宿主明确输入拒绝或请求身份冲突（invalid_input / conflict）→ invalid_input
  createSession.mockRejectedValueOnce(
    new SessionControlError("invalid_input", "Model selection is missing or ambiguous"),
  );
  await expect(
    createTool.handler({ project, prompt: "建会话", model: "ambiguous" }, context),
  ).rejects.toMatchObject({
    type: CoreErrorType.InvalidInput,
  });
  createSession.mockRejectedValueOnce(
    new SessionControlError("conflict", "Creation request now belongs to a different project"),
  );
  await expect(
    createTool.handler({ project, prompt: "建会话", retryOf: "call_other_project" }, context),
  ).rejects.toMatchObject({
    type: CoreErrorType.InvalidInput,
  });

  // 4. 连接中断（unavailable）或端口返回后输出解析异常：不映射为终态拒绝
  createSession.mockRejectedValueOnce(new SessionControlError("unavailable", "App connection closed"));
  await expect(createTool.handler({ project, prompt: "建会话" }, context)).rejects.toSatisfy(
    (err: { code?: string; type?: string }) =>
      err.code === "unavailable" &&
      err.type !== CoreErrorType.PermissionDenied &&
      err.type !== CoreErrorType.InvalidInput,
  );
  createSession.mockResolvedValueOnce({ malformed: true });
  await expect(createTool.handler({ project, prompt: "建会话" }, context)).rejects.toSatisfy(
    (err: { type?: string }) =>
      err.type !== CoreErrorType.PermissionDenied && err.type !== CoreErrorType.InvalidInput,
  );
});

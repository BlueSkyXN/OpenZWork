import { createServer, type IncomingHttpHeaders } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createToolCallId,
  ModelErrorCode,
  runWithModelInvocationContext,
  type ModelNetworkStatusEvent,
  type SessionEvent,
} from "@zcode/contracts";
import {
  builtInTools,
  createToolExecutor,
  createToolRegistry,
  PermissionService,
} from "@zcode/core";
import { createOtelObserver, createProcessOtelObserver } from "../src/otel-export/index.js";
import type { OtelOptions } from "../src/otel-export/contract.js";
import { createFaultModelFactory, FAULT_MODEL_SELECTION } from "./helpers/fault-provider-model.js";
import { checkOtelActivityCapacity } from "./helpers/otel-activity-capacity.js";

let root: string;
let endpoint: string;
let closeServer: () => Promise<void>;
let counter: number;
const requests: { url: string; json: string; headers: IncomingHttpHeaders }[] = [];
const warning = vi.fn();
const loadCredential = vi.fn(async (_key: string): Promise<string | null> => null);
const options = (): OtelOptions => ({ root, fetch, loadCredential, warn: warning });
const config = (extra = {}) =>
  writeFile(
    join(root, "otel.json"),
    JSON.stringify({
      enabled: true,
      endpoint,
      signals: ["traces", "metrics", "logs"],
      ...extra,
    }),
  );
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oz-otel-agent-"));
  counter = 0;
  requests.length = 0;
  warning.mockClear();
  loadCredential.mockClear();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url!, json: Buffer.concat(chunks).toString(), headers: req.headers });
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/api/public/otel/v1/traces")) {
      res.end(
        JSON.stringify({
          id: "123",
          name: "otel-ingestion-job",
          data: { name: "otel-ingestion-job", payload: { data: { fileKey: "private-object" } } },
        }),
      );
      return;
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback");
  endpoint = "http://127.0.0.1:" + address.port;
  closeServer = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServer();
  await rm(root, { recursive: true, force: true });
});

const event = (
  type: SessionEvent["type"],
  payload: unknown = {},
  turn = "internal-turn",
): SessionEvent => ({
  id: ("internal-event-" + ++counter) as never,
  type,
  payload,
  timestamp: new Date(1700000000000 + counter * 100),
  sequenceNumber: counter,
  sessionId: "internal-session" as never,
  turnId: turn as never,
  traceId: "internal-trace" as never,
});
const request = (overrides = {}) =>
  event("model_network_status", {
    type: "model_request_completed",
    requestId: "internal-request",
    attempt: 1,
    modelId: "private-model",
    providerId: "private-provider",
    baseURL: "https://private-host.invalid",
    requestHeaders: { Authorization: "private-header" },
    usage: { inputTokens: 25, outputTokens: 10, cacheReadTokens: 8, reasoningTokens: 2 },
    durationMs: 60,
    timeToFirstContentMs: 12,
    ...overrides,
  });
const start = () => event("turn_started", { input: "private-input" });
const finish = () =>
  event("turn_complete", {
    resultType: "success",
    response: "private-output",
    duration: 1200,
    toolCallCount: 1,
  });
const child = (e: SessionEvent): SessionEvent => ({
  ...e,
  sessionId: "internal-child" as never,
  turnId: "internal-child-turn" as never,
});

// 对应 core 的 mirrorSubagentToolEvent：父 sink 依次收到原事件和改写了会话、轮次及调用 ID 的镜像。
function childToolEvents(background: boolean) {
  const toolCallId = "internal-call";
  const original = [
    child(event("tool_call_started", { toolCallId, toolName: "Read" })),
    child(
      event("tool_call_result", {
        toolCallId,
        result: { success: true, content: "private-result" },
        duration: 5,
      }),
    ),
  ];
  return original.flatMap((raw) => [
    raw,
    event(raw.type, {
      ...(raw.payload as object),
      source: "subagent",
      childSessionId: raw.sessionId,
      childToolCallId: toolCallId,
      toolCallId: "tool_subagent_agent_1_internal-call",
      agentId: "agent_1",
      agentType: "Explore",
      parentToolCallId: "internal-parent-call",
      description: "private-description",
      toolName: "Read",
      ...(background ? { background: true } : {}),
    }),
  ]);
}
const body = (signal: string) =>
  JSON.parse(requests.find((row) => row.url.endsWith("/" + signal))!.json);
type Attribute = { key: string; value: { stringValue?: string; intValue?: string } };
const attribute = (attrs: Attribute[], key: string) =>
  attrs.find((attr) => attr.key === key)?.value;

describe("OZ-F018 Agent 实时 OTLP", () => {
  checkOtelActivityCapacity(event);

  it("OT-09 独立 Agent 只按个人配置中的布尔许可向非回环 HTTP 投递", async () => {
    const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({}),
    );
    const target = "http://collector.example.invalid/team";
    for (const allowInsecureHttp of [undefined, false, "true", true, false]) {
      send.mockClear();
      await config({ endpoint: target, signals: ["traces"], allowInsecureHttp });
      const observer = createOtelObserver({ ...options(), fetch: send });
      [start(), request(), finish()].forEach(observer.onSessionEvent);
      await observer.close();
      expect(send).toHaveBeenCalledTimes(allowInsecureHttp === true ? 1 : 0);
      if (allowInsecureHttp === true) {
        expect(send.mock.calls[0]?.[0]).toBe(target + "/v1/traces");
        expect(send.mock.calls[0]?.[1]?.body).toContain("invoke_agent");
      }
    }
  });

  it("OT-08 Langfuse 只投递链路，非空批次能识别摄取任务回执，不泄露凭据和正文", async () => {
    const credentialId = "92748178-a780-4c43-9b85-6394b46f1489";
    const langfuse = { projectId: "project-a" };
    const target = { endpoint: endpoint + "/prefix", langfuse };
    await config({ ...target, signals: ["traces"], credentialId });
    loadCredential.mockResolvedValueOnce(JSON.stringify({ ...target, token: "fixture-secret" }));
    const observer = createOtelObserver(options());
    [
      start(),
      request(),
      event("tool_call_result", { toolCallId: "internal-tool", duration: 4 }),
      finish(),
    ].forEach(observer.onSessionEvent);
    await observer.close();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/prefix/api/public/otel/v1/traces");
    expect(requests[0]!.json).not.toMatch(/internal-|private-|fixture-secret|project-a/);
    expect(requests[0]!.headers).toMatchObject({
      authorization: "Basic " + Buffer.from("project-a:fixture-secret").toString("base64"),
      "langfuse-project-id": "project-a",
      "x-langfuse-ingestion-version": "4",
    });
    const spans = body("traces").resourceSpans[0].scopeSpans[0].spans;
    expect(spans.map((span: { name: string }) => span.name).sort()).toEqual([
      "chat",
      "execute_tool",
      "invoke_agent",
    ]);
    expect(attribute(spans[0].attributes, "gen_ai.usage.input_tokens")).toEqual({ intValue: "25" });
    expect(attribute(spans[0].attributes, "gen_ai.request.model")).toBeUndefined();
    expect(warning).not.toHaveBeenCalled();
  });

  it("OT-08 直连不允许缺失或错误目标的凭据，通用接收端仍拒绝非标准应答", async () => {
    const credentialId = "92748178-a780-4c43-9b85-6394b46f1489";
    const direct = { langfuse: { projectId: "project-a" }, signals: ["traces"] };
    for (const id of [undefined, credentialId]) {
      await config({ ...direct, credentialId: id });
      if (id)
        loadCredential.mockResolvedValueOnce(
          JSON.stringify({
            endpoint,
            langfuse: { projectId: "project-b" },
            token: "wrong-target",
          }),
        );
      const observer = createOtelObserver(options());
      [start(), request(), finish()].forEach(observer.onSessionEvent);
      await observer.close();
      expect(requests).toHaveLength(0);
      expect(warning).toHaveBeenCalledWith("credentials");
      warning.mockClear();
    }
    await config({ signals: ["traces"] });
    const collector = createOtelObserver({
      ...options(),
      fetch: async () =>
        Response.json({
          id: "123",
          name: "otel-ingestion-job",
          data: { name: "otel-ingestion-job" },
        }),
    });
    [start(), request(), finish()].forEach(collector.onSessionEvent);
    await collector.close();
    expect(warning).toHaveBeenCalledWith("invalidResponse");
  });

  it("OT-01 自定义模型文件不能带入相邻的导出目标，独立 Server 跟随自己的凭据目录", async () => {
    vi.stubEnv("ZCODE_DATA_BASE_DIR", root);
    vi.stubEnv("ZCODE_PERSONAL_PROVIDER_CONFIG_FILE", join(root, "provider_config.json"));
    vi.stubEnv("ZCODE_CREDENTIALS_FILE", undefined);
    vi.stubEnv("ZCODE_HTTP_PROXY", undefined);
    await config();
    async function run() {
      const observer = createProcessOtelObserver(loadCredential, warning)!;
      [start(), request(), finish()].forEach(observer.onSessionEvent);
      await observer.close();
    }
    await run();
    expect(requests).toHaveLength(0);
    const isolated = join(root, "server", "credentials");
    await mkdir(isolated, { recursive: true });
    await writeFile(
      join(isolated, "otel.json"),
      JSON.stringify({ enabled: true, endpoint, signals: ["traces"] }),
    );
    vi.stubEnv("ZCODE_CREDENTIALS_FILE", join(isolated, "credentials.json"));
    await run();
    expect(requests.map((r) => r.url)).toEqual(["/v1/traces"]);
  });

  it("OT-01 缺失、损坏、关闭、配置错误、凭据不可用都不外发", async () => {
    for (const input of [
      undefined,
      "{invalid",
      JSON.stringify({ enabled: false, endpoint }),
      JSON.stringify({ enabled: true, endpoint: "http://not-local.invalid" }),
      JSON.stringify({
        enabled: true,
        endpoint,
        credentialId: "92748178-a780-4c43-9b85-6394b46f1489",
      }),
    ]) {
      if (input) await writeFile(join(root, "otel.json"), input);
      const observer = createOtelObserver(options());
      [
        start(),
        child(start()),
        request(),
        ...childToolEvents(true),
        child(finish()),
        finish(),
      ].forEach(observer.onSessionEvent);
      await observer.close();
    }
    expect(requests).toHaveLength(0);
    expect(loadCredential).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warning.mock.calls)).not.toContain(endpoint);
  });

  it("OT-04 失败尝试与成功重试分开计量，三种信号关联，去重且无正文与内部标识", async () => {
    await config();
    const observer = createOtelObserver(options());
    const completed = request({ attempt: 2 });
    [
      start(),
      event("model_network_status", {
        type: "model_request_started",
        requestId: "internal-request",
        attempt: 1,
      }),
      request({
        type: "model_request_failed",
        reason: "server_error",
        message: "private-error",
        usage: undefined,
        statusCode: 503,
      }),
      completed,
      completed,
      request({ attempt: 2 }),
      event("model_complete", { usage: { inputTokens: 999 }, content: "private-body" }),
      event("tool_call_started", {
        toolCallId: "internal-tool",
        toolName: "private-tool",
        input: "private-args",
      }),
      event("tool_call_result", {
        toolCallId: "internal-tool",
        duration: 24,
        result: { content: "private-result", isError: false },
      }),
      finish(),
    ].forEach(observer.onSessionEvent);
    await Promise.all([observer.close(), observer.close()]);
    expect(loadCredential).not.toHaveBeenCalled();
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests)).not.toMatch(/private-|internal-/);
    expect(requests.some((row) => row.json.includes('"intValue":"999"'))).toBe(false);
    const resource = body("traces").resourceSpans[0];
    const instance = attribute(resource.resource.attributes, "service.instance.id")?.stringValue;
    expect(instance).toMatch(/^[0-9a-f-]{36}$/);
    for (const data of [body("metrics").resourceMetrics, body("logs").resourceLogs]) {
      expect(attribute(data[0].resource.attributes, "service.instance.id")?.stringValue).toBe(
        instance,
      );
    }
    expect(attribute(resource.resource.attributes, "service.name")).toEqual({
      stringValue: "openzwork-agent",
    });
    const spans = resource.scopeSpans[0].spans;
    expect(spans.map((span: { name: string }) => span.name).sort()).toEqual([
      "chat",
      "chat",
      "execute_tool",
      "invoke_agent",
    ]);
    const parent = spans.find((span: { name: string }) => span.name === "invoke_agent");
    expect(parent.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(parent.parentSpanId).toBeUndefined();
    for (const span of spans) {
      expect(span.traceId).toBe(parent.traceId);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
      if (span !== parent) expect(span.parentSpanId).toBe(parent.spanId);
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano));
    }
    expect(spans[0].status.code).toBe(2);
    expect(attribute(spans[0].attributes, "error.type")?.stringValue).toBe("server_error");
    expect(attribute(spans[1].attributes, "gen_ai.usage.input_tokens")?.intValue).toBe("25");
    expect(attribute(spans[1].attributes, "gen_ai.usage.output_tokens")?.intValue).toBe("10");
    const metrics = body("metrics").resourceMetrics[0].scopeMetrics[0].metrics;
    const tokens = metrics.find(
      (metric: { name: string }) => metric.name === "gen_ai.client.token.usage",
    );
    expect(tokens.histogram.aggregationTemporality).toBe(1);
    expect(
      tokens.histogram.dataPoints
        .map((p: { sum: number }) => p.sum)
        .sort((a: number, b: number) => a - b),
    ).toEqual([10, 25]);
    expect(
      metrics.some(
        (metric: { name: string }) => metric.name === "gen_ai.client.operation.duration",
      ),
    ).toBe(true);
    const logs = body("logs").resourceLogs[0].scopeLogs[0].logRecords;
    expect(logs.map((log: { spanId: string }) => log.spanId)).toEqual(
      spans.map((span: { spanId: string }) => span.spanId),
    );
    expect(logs[0].severityNumber).toBe(17);
  });

  it.each(["http", "sse"])("OT-04 %s 在准入队列中取消，不产生任何模型信号", async (transport) => {
    await config();
    const observer = createOtelObserver(options());
    const controller = new AbortController();
    const statuses: ModelNetworkStatusEvent[] = [];
    const factory = createFaultModelFactory({
      apiFormat: "openai-chat-completions",
      baseURL: endpoint,
      statusSink: { publish: (status) => void statuses.push(status) },
    });
    try {
      const model = factory.modelFactory({ selection: FAULT_MODEL_SELECTION });
      const input = {
        messages: [{ role: "user" as const, content: "private-input" }],
        options: { maxOutputTokens: 1024 },
        abortSignal: controller.signal,
      };
      const pending = runWithModelInvocationContext(
        {
          modelRequestAdmission: {
            tryAcquire: () => undefined,
            async acquire() {
              controller.abort();
              throw controller.signal.reason;
            },
          },
        },
        () =>
          transport === "http"
            ? model.generateText(input)
            : model.streamText(input)[Symbol.asyncIterator]().next(),
      );
      await expect(pending).rejects.toMatchObject({ code: ModelErrorCode.ModelRequestCancelled });
    } finally {
      factory.dispose();
    }
    expect(statuses).toMatchObject([
      { transport, type: "model_request_queued" },
      { transport, type: "model_request_failed", reason: "cancelled", errorPhase: "connect" },
    ]);
    for (const status of [...statuses, statuses[1]!]) {
      observer.onSessionEvent(event("model_network_status", status));
    }
    await observer.close();
    expect(requests).toHaveLength(0);
    expect(warning).not.toHaveBeenCalled();
  });

  it("OT-04 排队取消不影响已开始的取消、普通错误、重试和直接终态", async () => {
    await config();
    const observer = createOtelObserver(options());
    const queued = (attempt: number) => request({ type: "model_request_queued", attempt });
    const cancel = (attempt: number) =>
      request({
        type: "model_request_failed",
        reason: "cancelled",
        durationMs: undefined,
        usage: undefined,
        attempt,
      });
    [
      start(),
      queued(1),
      cancel(1),
      cancel(1),
      queued(2),
      request({ type: "model_request_admitted", queuedMs: 100, attempt: 2 }),
      request({ type: "model_request_started", attempt: 2 }),
      queued(2),
      cancel(2),
      queued(3),
      request({
        type: "model_request_failed",
        reason: "server_error",
        attempt: 3,
        usage: undefined,
      }),
      request({ attempt: 4 }),
      finish(),
    ].forEach(observer.onSessionEvent);
    await observer.close();
    const spans = body("traces").resourceSpans[0].scopeSpans[0].spans;
    const logs = body("logs").resourceLogs[0].scopeLogs[0].logRecords;
    const metrics = body("metrics").resourceMetrics[0].scopeMetrics[0].metrics;
    const duration = metrics.find(
      (m: { name: string }) => m.name === "gen_ai.client.operation.duration",
    );
    for (const records of [spans, logs]) {
      expect(records).toHaveLength(4);
      expect(
        records.map(
          (r: { attributes: Attribute[] }) =>
            attribute(r.attributes, "openzwork.attempt")?.intValue,
        ),
      ).toEqual(["2", "3", "4", undefined]);
    }
    expect(duration.histogram.dataPoints).toMatchObject([
      { count: "1", sum: 0.2 },
      { count: "1", sum: 0.06 },
      { count: "1", sum: 0.06 },
    ]);
    for (const records of [spans, logs, duration.histogram.dataPoints]) {
      expect(attribute(records[0].attributes, "openzwork.outcome")?.stringValue).toBe("cancelled");
      expect(attribute(records[1].attributes, "error.type")?.stringValue).toBe("server_error");
      expect(attribute(records[2].attributes, "openzwork.outcome")?.stringValue).toBe("completed");
    }
  });

  it("OT-04 父会话镜像与重复终态不增加子工具的 span、日志和耗时计数", async () => {
    await config();
    const observer = createOtelObserver(options());
    const events = childToolEvents(false);
    [start(), child(start()), ...events, ...events.slice(2), child(finish()), finish()].forEach(
      observer.onSessionEvent,
    );
    await observer.close();
    expect(requests).toHaveLength(3);
    const spans = body("traces").resourceSpans[0].scopeSpans[0].spans;
    expect(spans.map((span: { name: string }) => span.name)).toEqual([
      "execute_tool",
      "invoke_agent",
      "invoke_agent",
    ]);
    expect(spans[0].parentSpanId).toBe(spans[1].spanId);
    expect(spans[0].traceId).toBe(spans[1].traceId);
    expect(spans[0].traceId).not.toBe(spans[2].traceId);
    const logs = body("logs").resourceLogs[0].scopeLogs[0].logRecords;
    expect(logs).toHaveLength(3);
    expect(logs[0].spanId).toBe(spans[0].spanId);
    const metrics = body("metrics").resourceMetrics[0].scopeMetrics[0].metrics;
    const duration = metrics.find((m: { name: string }) => m.name === "openzwork.tool.duration");
    expect(duration.histogram.dataPoints).toMatchObject([{ count: "1", sum: 0.005 }]);
    expect(JSON.stringify(requests)).not.toMatch(/private-|internal-/);
  });

  it("OT-05 父轮结束后切换接收端，只有新启动的独立后台工具可发往新地址", async () => {
    await config({ signals: ["traces"] });
    const observer = createOtelObserver(options());
    [start(), child(start()), finish()].forEach(observer.onSessionEvent);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await config({ endpoint: endpoint + "/next" });
    [...childToolEvents(true), child(finish())].forEach(observer.onSessionEvent);
    // 普通调用即使 ID 与镜像相似，也要按自身来源处理。
    const toolCallId = "tool_subagent_agent_2_independent";
    for (const e of [
      event("tool_call_started", { toolCallId }),
      event("tool_call_result", { toolCallId, duration: 17, result: { success: true } }),
    ])
      observer.onSessionEvent({ ...e, turnId: undefined });
    await observer.close();
    expect(requests[0]?.url).toBe("/v1/traces");
    expect(
      requests
        .slice(1)
        .map((r) => r.url)
        .sort(),
    ).toEqual(["/next/v1/logs", "/next/v1/metrics", "/next/v1/traces"]);
    const next = requests.find((r) => r.url === "/next/v1/traces")!;
    const spans = JSON.parse(next.json).resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(1);
    expect(spans[0].parentSpanId).toBeUndefined();
    expect(attribute(spans[0].attributes, "openzwork.duration_ms")?.intValue).toBe("17");
    expect(body("logs").resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(1);
    const metrics = body("metrics").resourceMetrics[0].scopeMetrics[0].metrics;
    expect(metrics[0].histogram.dataPoints).toMatchObject([{ count: "1", sum: 0.017 }]);
  });

  it("OT-04 执行中取消和普通失败按工具错误类型区分，三类信号一致", async () => {
    await config();
    const observer = createOtelObserver(options());
    const { sessionId, turnId } = start();
    const controller = new AbortController();
    const registry = createToolRegistry();
    const tool = builtInTools.find((entry) => entry.metadata.name === "TodoRead")!;
    registry.register({
      ...tool,
      handler: async () => {
        // 首次进入 handler 后触发真实取消；第二次只抛出带取消字样的普通异常。
        if (!controller.signal.aborted) controller.abort();
        throw new Error("private-error: tool_cancelled");
      },
    });
    const executor = createToolExecutor({
      sessionId,
      turnId,
      registry,
      permissionService: new PermissionService(),
      emitEvent: async (e) => observer.onSessionEvent(e),
    });
    const call = (id: string) => ({
      id: createToolCallId(id),
      name: tool.metadata.name,
      input: {},
    });
    const cancelled = await executor.execute(call("internal-cancel"), {
      signal: controller.signal,
    });
    expect(cancelled.error?.type).toBe("tool_cancelled");
    const failed = await executor.execute(call("internal-failure"));
    expect(failed.error?.message).toContain("tool_cancelled");
    await observer.close();
    expect(JSON.stringify(requests)).not.toMatch(/private-|internal-|tool_cancelled|TodoRead/);
    const spans = body("traces").resourceSpans[0].scopeSpans[0].spans;
    const logs = body("logs").resourceLogs[0].scopeLogs[0].logRecords;
    const metrics = body("metrics").resourceMetrics[0].scopeMetrics[0].metrics;
    expect(spans).toMatchObject([
      { name: "execute_tool", status: { code: 0 } },
      { name: "execute_tool", status: { code: 2 } },
    ]);
    expect(logs).toMatchObject([
      {
        spanId: spans[0].spanId,
        severityNumber: 9,
        body: { stringValue: "execute_tool.cancelled" },
      },
      { spanId: spans[1].spanId, severityNumber: 17, body: { stringValue: "execute_tool.error" } },
    ]);
    expect(metrics).toMatchObject([
      {
        name: "openzwork.tool.duration",
        histogram: { dataPoints: [{ count: "1" }, { count: "1" }] },
      },
    ]);
    for (const records of [spans, logs, metrics[0].histogram.dataPoints]) {
      expect(attribute(records[0].attributes, "openzwork.outcome")?.stringValue).toBe("cancelled");
      expect(attribute(records[0].attributes, "error.type")).toBeUndefined();
      expect(attribute(records[1].attributes, "openzwork.outcome")?.stringValue).toBe("error");
      expect(attribute(records[1].attributes, "error.type")?.stringValue).toBe("tool_error");
    }
  });

  it("OT-04 只发选定信号，模型名需显式选择，取消和失败保留不同结果", async () => {
    await config({ signals: ["traces"], includeModel: true, serviceName: "custom-agent" });
    const observer = createOtelObserver(options());
    [
      start(),
      request(),
      event("turn_complete", { resultType: "cancelled" }),
      event("turn_started", {}, "other"),
      event("turn_error", { error: { message: "private-error" } }, "other"),
    ].forEach(observer.onSessionEvent);
    await observer.close();
    expect(requests.map((r) => r.url)).toEqual(["/v1/traces"]);
    expect(requests[0]?.json).toContain("custom-agent");
    expect(requests[0]?.json).toContain("private-model");
    expect(requests[0]?.json).not.toContain("private-error");
    const spans = body("traces").resourceSpans[0].scopeSpans[0].spans;
    expect(spans[1].status.code).toBe(0);
    expect(spans[2].status.code).toBe(2);
    expect(spans[2].traceId).not.toBe(spans[1].traceId);
  });

  it("OT-04 同一实例跨批次的 delta 时间连续，模型名不能夹带地址或绝对路径", async () => {
    await config({ signals: ["metrics"], includeModel: true });
    const observer = createOtelObserver(options());
    [start(), request({ modelId: "org/model-1:small" })].forEach(observer.onSessionEvent);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    [
      request({ modelId: "https://private-host.invalid/v1", attempt: 2 }),
      request({ modelId: "/private-folder/model", attempt: 3 }),
      finish(),
    ].forEach(observer.onSessionEvent);
    await observer.close();
    expect(requests).toHaveLength(2);
    expect(requests[0]?.json).toContain("org/model-1:small");
    expect(requests[1]?.json).not.toContain("private-");
    const [first, second] = requests.map((r) => JSON.parse(r.json).resourceMetrics[0]);
    expect(first.resource).toEqual(second.resource);
    const a = first.scopeMetrics[0].metrics[0].histogram.dataPoints[0];
    const b = second.scopeMetrics[0].metrics[0].histogram.dataPoints[0];
    expect(a.timeUnixNano).toBe(b.startTimeUnixNano);
    expect(b.count).toBe("2");
    expect(BigInt(b.timeUnixNano)).toBeGreaterThan(BigInt(b.startTimeUnixNano));
  });

  it("OT-05 新配置从下一轮生效，正在进行的旧轮次绝不转投", async () => {
    await config({ signals: ["traces"] });
    const observer = createOtelObserver(options());
    [start(), request()].forEach(observer.onSessionEvent);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await config({ signals: ["logs"], endpoint: endpoint + "/second" });
    [
      request({ attempt: 2 }),
      finish(),
      event("turn_started", {}, "second"),
      event("turn_complete", { resultType: "success" }, "second"),
    ].forEach(observer.onSessionEvent);
    await observer.close();
    expect(requests.map((r) => r.url)).toEqual(["/v1/traces", "/second/v1/logs"]);
    expect(body("logs").resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(1);
  });

  it("OT-05 同一进程并发会话分离父链，后台调用不能在切换后被转投", async () => {
    await config({ signals: ["traces"] });
    const observer = createOtelObserver(options());
    const peer = (e: SessionEvent) => ({ ...e, sessionId: "peer" as never });
    const background = (p: object) => ({ ...request(p), turnId: undefined });
    [
      start(),
      peer(start()),
      request(),
      peer(request()),
      background({ type: "model_request_started", requestId: "background" }),
      background({ type: "model_request_queued", requestId: "waiting" }),
      finish(),
      peer(finish()),
    ].forEach(observer.onSessionEvent);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const before = body("traces").resourceSpans[0];
    const spans = before.scopeSpans[0].spans;
    expect(spans).toHaveLength(4);
    expect(spans[0].traceId).not.toBe(spans[1].traceId);
    expect(spans[0].parentSpanId).toBe(spans[2].spanId);
    expect(spans[1].parentSpanId).toBe(spans[3].spanId);
    await config({ signals: ["traces"], endpoint: endpoint + "/next" });
    observer.onSessionEvent(background({ requestId: "background" }));
    observer.onSessionEvent(
      background({ type: "model_request_admitted", requestId: "waiting", queuedMs: 10 }),
    );
    observer.onSessionEvent(background({ type: "model_request_started", requestId: "waiting" }));
    observer.onSessionEvent(background({ requestId: "waiting" }));
    observer.onSessionEvent(background({ requestId: "new" }));
    await observer.close();
    const after = JSON.parse(requests[1]!.json).resourceSpans[0];
    expect(after.scopeSpans[0].spans).toHaveLength(1);
    expect(attribute(after.resource.attributes, "service.instance.id")).not.toEqual(
      attribute(before.resource.attributes, "service.instance.id"),
    );
  });

  it("OT-05 解密时关闭导出不再发送，退出预算耗尽也不发起新请求", async () => {
    const credentialId = "92748178-a780-4c43-9b85-6394b46f1489";
    await config({ credentialId });
    const credential = Promise.withResolvers<string>();
    loadCredential.mockImplementationOnce(() => credential.promise);
    const observer = createOtelObserver(options());
    [start(), request(), finish()].forEach(observer.onSessionEvent);
    await vi.waitFor(() => expect(loadCredential).toHaveBeenCalledTimes(1));
    await config({ enabled: false, credentialId });
    credential.resolve(JSON.stringify({ endpoint, token: "synthetic" }));
    await observer.close();
    expect(requests).toHaveLength(0);
    await config();
    const expired = createOtelObserver(options());
    [start(), request(), finish()].forEach(expired.onSessionEvent);
    await expired.close(0);
    expect(requests).toHaveLength(0);
  });

  it("OT-05 阻塞的收集器不阻塞事件入队，队列过载可诊断，关闭有上限", async () => {
    await config({ signals: ["traces"] });
    const received = vi.fn();
    const observer = createOtelObserver({
      ...options(),
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          received();
          init?.signal?.addEventListener("abort", () => reject(new Error("private-server")), {
            once: true,
          });
        }),
    });
    observer.onSessionEvent(start());
    for (let i = 0; i < 800; i++) observer.onSessionEvent(request({ requestId: String(i) }));
    await vi.waitFor(() => expect(received).toHaveBeenCalled());
    const before = Date.now();
    await observer.close();
    expect(Date.now() - before).toBeLessThan(2000);
    expect(received).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith("queue_full");
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private-");
  });

  it("OT-05 仅临时失败重试，部分拒收不重试", async () => {
    await config({ signals: ["traces"] });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({ partialSuccess: { rejectedSpans: "1", errorMessage: "private-text" } }),
      );
    const observer = createOtelObserver({ ...options(), fetch: fetcher });
    [start(), request(), finish()].forEach(observer.onSessionEvent);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await observer.close();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith("partial");
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private-text");
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Emitter } from "@zcode/rpc";
import type { ModelSelectionView } from "@zcode/provider";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import { V4_METHODS, type CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import { createAppControlService } from "../src/app-control/index.js";
import { createHostZbot, ZBOT_PLUGIN_ID, ZbotStore } from "../src/zbot-openzwork/index.js";
import { createZCodeAgentConnectionScope } from "../src/zcode-agent/zcodeAgentConnectionScope.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { ZCodeProtocolClient } from "../src/zcode-agent/zcodeProtocolClient.js";

const { request, getClient } = vi.hoisted(() => ({ request: vi.fn(), getClient: vi.fn() }));
vi.mock("../src/zcode-agent/zcodeAgentProcessManager.js", () => ({
  ZCodeAgentProcessManager: class {
    // OpenZWork v3.17.1：目录协商按 isSharedRuntime 判定共享 runtime；测试为独立 runtime。
    isSharedRuntime = () => false;
    getClient = getClient;
    onRuntimeLifecycle() {
      return { dispose() {} };
    }
    onRuntimeRestarted() {
      return { dispose() {} };
    }
    markReady() {}
    disposeAll() {}
  },
}));

const MODEL_COMMANDS = [
  "createSession",
  "createSelectionSideSession",
  "sendText",
  "sendGoalCommand",
  "compact",
  "forkAssistant",
  "editUserQuery",
  "retryTurn",
  "sendQueuedNow",
  "switchModelConfig",
] as const;
const READY_VIEW = {
  revision: 1,
  providers: [{ providerId: "personal", config: {}, models: [{ modelId: "model", config: {} }] }],
} as ModelSelectionView;

let root: string;
let service: ReturnType<typeof createZCodeAgentService>;
let refresh: () => Promise<unknown>;
let client: {
  request: typeof request;
  transportKind: "stdio";
  onNotification: () => { dispose(): void };
  onRequest: () => { dispose(): void };
  onClose: () => { dispose(): void };
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "provider-refresh-barrier-"));
  setDataBaseDir(root);
  refresh = async () => ({ refreshed: true });
  request
    .mockReset()
    .mockImplementation(
      async (method: string, params: unknown, schema: { parse(value: unknown): unknown }) => {
        // OpenZWork v3.17.1：workspace 启动新增 runtime/capabilities 目录来源协商（先于命令屏障），
        // mock 提供最小应答；sessionWorkspaceRouting 缺省为 false（非共享 runtime 不受影响）。
        if (method === zcodeProtocolMethods.runtimeCapabilities) return schema.parse({});
        if (method === zcodeProtocolMethods.providerRefreshRegistry)
          return schema.parse(await refresh());
        if (method === V4_METHODS.command)
          return schema.parse({
            commandId: (params as CommandEnvelope).commandId,
            status: "accepted",
            revisionAtDecision: 1,
          });
        throw new Error(`Unexpected method ${method}`);
      },
    );
  client = {
    request,
    transportKind: "stdio",
    onNotification: () => ({ dispose() {} }),
    onRequest: () => ({ dispose() {} }),
    onClose: () => ({ dispose() {} }),
  };
  getClient.mockReset().mockResolvedValue(client);
  service = createZCodeAgentService({
    modelSelectionReadinessSource: { getView: async () => READY_VIEW },
  });
  await service.initialize({ workspacePath: root });
  request.mockClear();
});

afterEach(async () => {
  service?.disposeAll();
  setDataBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

function command(type: CommandEnvelope["type"]): CommandEnvelope {
  return {
    commandId: `command-${type}`,
    clientId: "trusted-host",
    sessionId: "session",
    type,
    payload:
      type === "createSession"
        ? { workspaceId: "workspace" }
        : type === "sendText"
          ? { text: "hello" }
          : // v3.18.0 起 forkAssistant 载荷要求 conversationRow target（吸收上游 schema）。
            type === "forkAssistant"
            ? { target: { rowId: 0, entityId: "entity" } }
            : {},
    issuedAt: 1,
  };
}

it.each([
  "目标复核",
  "输入能力",
  "刷新配置",
  "本机停用再开",
  "其他窗口停用再开",
  "停用超时后迟到写入",
  "存储等待时停用",
  "存储等待时停用再开",
  "存储等待时回收",
  "刷新失败",
  "本窗口观察停用后刷新失败",
  "请求入口回收",
  "已交给传输后断开",
  "无准备信号",
  "存储就绪后正常提交",
  "存储就绪且已发出后切换",
  "开关读取失败",
  "停用写入失败",
  "等待回执",
  "正常",
] as const)("OZ-F015 ZB-44 返工派发与跨窗口开关：%s", async (phase) => {
  const store = await ZbotStore.open(join(getAppConfigDir(), "zbot.sqlite"), join(root, "backup"));
  const target = { workspacePath: root, sourceServerId: "local", sessionId: "sess_notes" };
  const { id } = store.insertDelegation({
    assistantId: "core",
    target,
    commandId: "original",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 });
  let enabled = true;
  let ready = false;
  let failRead = false;
  const lateWrite = Promise.withResolvers<void>();
  const task = {
    taskId: target.sessionId,
    hostId: "local",
    workspacePath: root,
    projectId: null,
    title: "Notes",
    archived: false,
    pinned: false,
  };
  const readTree = async () => {
    if (ready && phase === "目标复核" && enabled) await disable();
    return { projects: [], tasks: [task] };
  };
  const control = createAppControlService({
    sourceServerId: "local",
    projects: { readTree },
    agent: service,
  } as never);
  const deps = {
    agent: {
      listPlugins: async () => {
        if (failRead) throw new Error("plugin read failed");
        return { plugins: [{ id: ZBOT_PLUGIN_ID, enabled }] };
      },
      setPluginEnabled: async (input: { enabled: boolean }) => {
        if (phase === "停用写入失败") throw new Error("plugin write failed");
        if (phase === "停用超时后迟到写入" && !input.enabled) {
          void lateWrite.promise.then(() => {
            enabled = false;
          });
          throw new Error("plugin timeout");
        }
        enabled = input.enabled;
      },
      ensureSessionReady: async () => {
        ready = true;
      },
    },
    models: { onDidChange: () => ({ dispose() {} }) },
  } as never;
  const owner = createHostZbot(deps);
  const peer = createHostZbot(deps);
  owner.attach({ sourceServerId: "local", service: owner.observe(control) });
  async function disable() {
    expect((await peer.service.setEnabled(false)).enabled).toBe(false);
  }
  vi.spyOn(service, "readSession").mockResolvedValue({
    runtime: {},
    projection: { pendingPermissions: [], status: "completed" },
  } as never);
  vi.spyOn(service, "supportsExtensionInputSource").mockImplementation(async () => {
    if (phase === "输入能力") await disable();
    return true;
  });
  refresh = async () => {
    if (phase === "刷新配置") await disable();
    if (phase === "本窗口观察停用后刷新失败") {
      await disable();
      expect((await owner.service.getOverview()).enabled).toBe(false);
      await peer.service.setEnabled(true);
    }
    if (phase === "刷新失败" || phase === "本窗口观察停用后刷新失败")
      throw new Error("unavailable");
    if (phase === "开关读取失败") failRead = true;
    if (phase === "停用写入失败")
      await expect(peer.service.setEnabled(false)).rejects.toThrow("plugin write failed");
    if (phase === "本机停用再开") {
      await owner.service.setEnabled(false);
      await owner.service.setEnabled(true);
    }
    if (phase === "其他窗口停用再开") {
      await disable();
      expect((await peer.service.setEnabled(true)).enabled).toBe(true);
    }
    if (phase === "停用超时后迟到写入") {
      await expect(peer.service.setEnabled(false)).rejects.toThrow("plugin timeout");
      expect((await peer.service.getOverview()).enabled).toBe(true);
      lateWrite.resolve();
      await lateWrite.promise;
      expect(enabled).toBe(false);
      expect((await peer.service.setEnabled(true)).enabled).toBe(true);
    }
    return { refreshed: true };
  };
  const respond = request.getMockImplementation()!;
  const incoming = new Emitter<ZCodeProtocolMessage>();
  const wire: CommandEnvelope[] = [];
  const protocol = new ZCodeProtocolClient({
    kind: "memory",
    onMessage: incoming.event,
    onClose: () => ({ dispose() {} }),
    dispose() {},
    async send(message) {
      if (!("id" in message) || !("method" in message) || message.method !== V4_METHODS.command)
        throw new Error("expected V4 command");
      const envelope = message.params as CommandEnvelope;
      wire.push(envelope);
      if (phase === "已交给传输后断开") throw new Error("unavailable");
      // 命令已交给传输层，开关写入不能反过来等这笔命令的回执。
      if (phase === "等待回执" || phase === "存储就绪且已发出后切换") await disable();
      if (phase === "存储就绪且已发出后切换") await peer.service.setEnabled(true);
      incoming.fire({
        id: message.id,
        result: { commandId: envelope.commandId, status: "accepted", revisionAtDecision: 1 },
      });
    },
  });
  request.mockImplementation((method, params, schema, options) => {
    if (method !== V4_METHODS.command) return respond(method, params, schema, options);
    if (phase === "无准备信号") return Promise.reject(new Error("unavailable"));
    if (phase === "请求入口回收") protocol.dispose();
    return protocol.request(method, params, schema, options);
  });
  const progress = (phase: "checking" | "ready", sequence: number) =>
    incoming.fire({
      method: "startup/storageState",
      params: {
        schemaVersion: 1,
        attemptId: "test",
        databaseKind: "session",
        databaseId: "fixture",
        elapsedMs: 0,
        phase,
        sequence,
      },
    });
  const wait = vi.spyOn(protocol.storageStartup, "wait");
  const waiting = phase.startsWith("存储");
  try {
    if (waiting) progress("checking", 1);
    const submission = owner.service.requestRevision({
      delegationId: id,
      requestId: "r",
      text: "再核对",
    });
    if (waiting) {
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      expect(protocol.pendingRequestCount).toBe(0);
      expect(wire).toHaveLength(0);
      if (phase === "存储等待时停用" || phase === "存储等待时停用再开") await disable();
      if (phase === "存储等待时停用再开") await peer.service.setEnabled(true);
      if (phase === "存储等待时回收") protocol.dispose();
      else progress("ready", 2);
    }
    const sent = [
      "正常",
      "等待回执",
      "存储就绪后正常提交",
      "存储就绪且已发出后切换",
      "已交给传输后断开",
    ].includes(phase);
    const tracked = sent || phase === "无准备信号";
    if (tracked) expect((await submission).admission).toBe("unknown");
    else
      await expect(submission).rejects.toMatchObject({
        code: expect.stringMatching(/cancelled|unavailable/),
      });
    const commands = request.mock.calls.filter(([method]) => method === V4_METHODS.command);
    expect(commands).toHaveLength(waiting || tracked || phase === "请求入口回收" ? 1 : 0);
    expect(wire).toHaveLength(sent ? 1 : 0);
    expect(protocol.pendingRequestCount).toBe(0);
    expect(protocol.pendingOperationRequestCount).toBe(0);
    if (sent) {
      const envelope = commands[0]![1];
      expect(envelope).toMatchObject({
        sessionId: target.sessionId,
        type: "sendText",
        payload: { text: "再核对", source: { kind: "extension", pluginId: ZBOT_PLUGIN_ID } },
      });
      expect(structuredClone(envelope)).toEqual(envelope);
      expect(wire[0]).toEqual(envelope);
    }
    expect(store.openDelegations()).toHaveLength(tracked ? 1 : 0);
    expect(enabled).toBe(
      !["目标复核", "输入能力", "刷新配置", "等待回执", "存储等待时停用"].includes(phase),
    );
    if (["其他窗口停用再开", "停用写入失败", "停用超时后迟到写入"].includes(phase)) {
      // 本人主动重发可以使用原表单的请求号；旧准备过程不能抢先提交或登记。
      refresh = async () => ({ refreshed: true });
      const result = await owner.service.requestRevision({
        delegationId: id,
        requestId: "r",
        text: "本人重新提交",
      });
      // 本夹具的 ACK 只有状态、没有 inputAccepted，仍按原命令跟踪。
      expect(result.admission).toBe("unknown");
      const retried = request.mock.calls.filter(([method]) => method === V4_METHODS.command);
      expect(retried).toHaveLength(1);
      expect(retried[0]![1]).toMatchObject({ payload: { text: "本人重新提交" } });
      expect(store.getDelegation(result.delegationId!)?.revisionOf).toBe(id);
    }
  } finally {
    owner.dispose();
    peer.dispose();
    protocol.dispose();
    incoming.dispose();
    store.close();
  }
});

it("OZ-F015 其他扩展仍按原来源和投递方式直接派发", async () => {
  const task = { taskId: "sess_other", hostId: "local", workspacePath: root, projectId: null };
  const control = createAppControlService({
    sourceServerId: "local",
    projects: { readTree: async () => ({ projects: [], tasks: [task] }) },
    agent: service,
  } as never);
  vi.spyOn(service, "supportsExtensionInputSource").mockResolvedValue(true);
  const source = { kind: "extension" as const, pluginId: "other@marketplace" };
  const context = await control.bindClient({
    kind: "client",
    clientId: `extension:${source.pluginId}`,
    connectionId: "other",
    sourceServerId: "local",
    signal: new AbortController().signal,
    inputSource: source,
    assertCurrent() {},
  });
  await control.control.sendToSession(context, {
    session: { kind: "app", sourceServerId: "local", workspacePath: root, sessionId: task.taskId },
    requestId: "other",
    prompt: "单独发送",
  });
  const commands = request.mock.calls.filter(([method]) => method === V4_METHODS.command);
  expect(commands).toHaveLength(1);
  expect(commands[0]![1]).toMatchObject({
    sessionId: task.taskId,
    type: "sendText",
    payload: { text: "单独发送", source, requestedDelivery: "queue" },
  });
});

it("OW-P046：没有会话时也通过本机管理进程读取项目用量及相同截止时间", async () => {
  const coldService = createZCodeAgentService();
  try {
    for (const sessionIds of [[], ["session-a"]]) {
      const params = { range: "7d" as const, timeZone: "UTC", until: 12345, sessionIds };
      getClient.mockClear();
      request.mockResolvedValueOnce({ source: "agent-db" });
      await expect(coldService.getAppUsageStats(params)).resolves.toEqual({ source: "agent-db" });
      expect(getClient).toHaveBeenCalledWith({
        workspacePath: join(root, ".openzwork", "plugin-workspace"),
      });
      expect(request).toHaveBeenLastCalledWith(V4_METHODS.usageStats, params, expect.any(Object));
    }
  } finally {
    coldService.disposeAll();
  }
});

describe.each(["desktop-continuous", "web-remote-replayable"] as const)(
  "Worker Personal Config barrier: %s",
  (clientMode) => {
    function facade() {
      return createZCodeAgentConnectionScope(service, {
        connectionId: `connection-${clientMode}`,
        clientMode,
        role: "trusted-host-relay",
      }).service;
    }

    it.each(MODEL_COMMANDS)(
      "waits for Worker refresh before %s reaches admission",
      async (type) => {
        const gate = Promise.withResolvers<unknown>();
        refresh = () => gate.promise;
        const sending = facade().sendConversationCommandV4({
          workspacePath: root,
          envelope: command(type),
        });
        const result = sending.then(
          (ack) => ({ ack }),
          (error: unknown) => ({ error }),
        );
        try {
          await vi.waitFor(() => expect(request).toHaveBeenCalled());
          expect(request.mock.calls.map(([method]) => method)).toEqual([
            zcodeProtocolMethods.providerRefreshRegistry,
          ]);
          expect(request).toHaveBeenCalledWith(
            zcodeProtocolMethods.providerRefreshRegistry,
            { reason: "v4_command" },
            expect.any(Object),
          );
          gate.resolve({ refreshed: true });
          await expect(result).resolves.toMatchObject({ ack: { status: "accepted" } });
          expect(request.mock.calls.map(([method]) => method)).toEqual([
            zcodeProtocolMethods.providerRefreshRegistry,
            V4_METHODS.command,
          ]);
          expect(getClient).toHaveBeenCalledTimes(1);
          if (type === "sendText")
            expect(request.mock.calls[1]?.[1]).toMatchObject({
              payload: { inputOrigin: clientMode === "desktop-continuous" ? "desktop" : "mobile" },
            });
        } finally {
          gate.resolve({ refreshed: true });
          await result;
        }
      },
    );

    it.each(["request-error", "invalid-result"] as const)(
      "rejects %s without admission and retries a later refresh",
      async (failure) => {
        const error = new Error("Worker registry read failed");
        refresh = async () => {
          if (failure === "request-error") throw error;
          return { refreshed: false };
        };
        const scoped = facade();
        const sending = scoped.sendConversationCommandV4({
          workspacePath: root,
          envelope: command("switchModelConfig"),
        });
        if (failure === "request-error") await expect(sending).rejects.toBe(error);
        else await expect(sending).rejects.toThrow();
        expect(request.mock.calls.map(([method]) => method)).toEqual([
          zcodeProtocolMethods.providerRefreshRegistry,
        ]);
        refresh = async () => ({ refreshed: true });
        await expect(
          scoped.sendConversationCommandV4({ workspacePath: root, envelope: command("sendText") }),
        ).resolves.toMatchObject({ status: "accepted" });
        expect(request.mock.calls.map(([method]) => method)).toEqual([
          zcodeProtocolMethods.providerRefreshRegistry,
          zcodeProtocolMethods.providerRefreshRegistry,
          V4_METHODS.command,
        ]);
      },
    );

    it("keeps stop independent of a failed refresh", async () => {
      refresh = async () => {
        throw new Error("refresh unavailable");
      };
      await expect(
        facade().sendConversationCommandV4({ workspacePath: root, envelope: command("stop") }),
      ).resolves.toMatchObject({ status: "accepted" });
      expect(request.mock.calls.map(([method]) => method)).toEqual([V4_METHODS.command]);
    });
  },
);

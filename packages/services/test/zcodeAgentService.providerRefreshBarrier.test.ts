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
import {
  createHostZbot,
  createZbotService,
  ZBOT_PLUGIN_ID,
  ZbotStore,
} from "../src/zbot-openzwork/index.js";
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
    if (phase === "开关读取失败") failRead = true;
    if (phase === "停用写入失败")
      await expect(peer.service.setEnabled(false)).rejects.toThrow("plugin write failed");
    if (phase === "本机停用再开") {
      await owner.service.setEnabled(false);
      await owner.service.setEnabled(true);
    }
    return { refreshed: true };
  };
  const respond = request.getMockImplementation()!;
  request.mockImplementation(async (...args) => {
    // CLI 已收到命令后才停用，写开关不能反过来等这笔命令的回执。
    if (phase === "等待回执" && args[0] === V4_METHODS.command) await disable();
    return respond(...args);
  });
  try {
    const submission = owner.service.requestRevision({
      delegationId: id,
      requestId: "r",
      text: "再核对",
    });
    const sent = phase === "正常" || phase === "等待回执" || phase === "停用写入失败";
    if (sent) await submission;
    else
      await expect(submission).rejects.toMatchObject({
        code: expect.stringMatching(/cancelled|unavailable/),
      });
    const commands = request.mock.calls.filter(([method]) => method === V4_METHODS.command);
    expect(commands).toHaveLength(sent ? 1 : 0);
    if (sent) {
      const envelope = commands[0]![1];
      expect(envelope).toMatchObject({
        sessionId: target.sessionId,
        type: "sendText",
        payload: { text: "再核对", source: { kind: "extension", pluginId: ZBOT_PLUGIN_ID } },
      });
      expect(structuredClone(envelope)).toEqual(envelope);
    }
    expect(store.openDelegations()).toHaveLength(sent ? 1 : 0);
    expect(enabled).toBe(!["目标复核", "输入能力", "刷新配置", "等待回执"].includes(phase));
  } finally {
    owner.dispose();
    peer.dispose();
    store.close();
  }
});

it.each(["协商能力时停用", "已发出恢复请求后停用", "刷新配置时停用", "正常"] as const)(
  "OZ-F015 ZB-03/42 结果唤醒的生命周期和派发边界：%s",
  async (phase) => {
    const store = await ZbotStore.open(
      join(getAppConfigDir(), "zbot.sqlite"),
      join(root, "backup"),
    );
    const target = { workspacePath: root, sourceServerId: "local", sessionId: "sess_core" };
    const start = Date.now() - 61_000;
    store.saveCore({ workspacePath: root, now: start });
    store.adoptSession("core", target, start);
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: { ...target, sessionId: "sess_worker" },
      kind: "send",
      commandId: "worker",
      title: "交付",
      createdAt: start,
    });
    store.updateDelegation(id, { status: "completed", settledAt: start }, start);
    let enabled = true;
    let activationCount = 0;
    let confirmed = false;
    const ensure = vi.fn((p: typeof target) => service.ensureSessionReady(p));
    const deps = {
      agent: {
        listPlugins: async () => ({ plugins: [{ id: ZBOT_PLUGIN_ID, enabled }] }),
        setPluginEnabled: async (input: { enabled: boolean }) => {
          enabled = input.enabled;
        },
        ensureSessionReady: ensure,
      },
      models: { onDidChange: () => ({ dispose() {} }) },
    } as never;
    const owner = createHostZbot(deps);
    const peer = createHostZbot(deps);
    const disable = async () => {
      confirmed = !(await peer.service.setEnabled(false)).enabled;
    };
    const incoming = new Emitter<ZCodeProtocolMessage>();
    const protocol = new ZCodeProtocolClient({
      kind: "memory",
      onMessage: incoming.event,
      onClose: () => ({ dispose() {} }),
      dispose() {},
      async send(message) {
        if (!("method" in message) || !("id" in message))
          throw new Error("expected lifecycle request");
        if (message.method === zcodeProtocolMethods.runtimeCapabilities) {
          if (phase === "协商能力时停用" && !confirmed) await disable();
          incoming.fire({ id: message.id, result: { sessionLifecycleWorkspace: true } });
        } else if (message.method === zcodeProtocolMethods.sessionLifecycleEnsureReady) {
          activationCount++;
          if (phase === "已发出恢复请求后停用") await disable();
          incoming.fire({ id: message.id, result: { completed: true } });
        } else throw new Error("unexpected lifecycle method");
      },
    });
    Object.assign(client, { sessionLifecycle: protocol.sessionLifecycle });
    vi.spyOn(service, "supportsExtensionInputSource").mockResolvedValue(true);
    vi.spyOn(service, "readSession").mockResolvedValue({
      runtime: {},
      projection: { pendingPermissions: [], status: "completed" },
    } as never);
    refresh = async () => {
      if (phase === "刷新配置时停用") await disable();
      return { refreshed: true };
    };
    const task = {
      taskId: target.sessionId,
      hostId: "local",
      workspacePath: root,
      title: "助理",
      archived: false,
      pinned: false,
    };
    const control = createAppControlService({
      sourceServerId: "local",
      projects: { readTree: async () => ({ projects: [], tasks: [task] }) },
      agent: service,
    } as never);
    try {
      owner.attach({ sourceServerId: "local", service: owner.observe(control) });
      await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
      await Promise.allSettled([ensure.mock.results[0]!.value]);
      const commands = () => request.mock.calls.filter(([m]) => m === V4_METHODS.command);
      await vi.waitFor(() => {
        if (phase === "正常") expect(commands()).toHaveLength(1);
        else expect(confirmed).toBe(true);
        expect(store.automatic.usage(Date.now()).used).toBe(phase === "正常" ? 1 : 0);
      });
      expect(activationCount).toBe(phase === "协商能力时停用" ? 0 : 1);
      expect(commands()).toHaveLength(phase === "正常" ? 1 : 0);
      if (phase === "协商能力时停用") {
        // 同一工作区的普通调用没有关联本批授权，停用 Zbot 后仍可恢复自己的会话。
        await service.ensureSessionReady({ ...target, sessionId: "sess_other" });
        expect(activationCount).toBe(1);
        expect(commands()).toHaveLength(0);
      }
    } finally {
      owner.dispose();
      peer.dispose();
      protocol.dispose();
      incoming.dispose();
      store.close();
    }
  },
);

it.each([
  "目标复核失败",
  "输入能力检查失败",
  "工作区检查失败",
  "连接失败",
  "刷新失败",
  "刷新失败且有下一批",
  "已有预占时刷新失败",
] as const)("OZ-F015 ZB-18/19 跟进在 V4 请求前失败：%s", async (phase) => {
  const store = await ZbotStore.open(join(root, "reports.sqlite"), join(root, "backup"));
  const target = { workspacePath: root, sourceServerId: "local", sessionId: "sess_core" };
  let now = new Date(2026, 9, 20, 12).getTime();
  const originalDay = now;
  const prior = phase === "已有预占时刷新失败";
  const two = phase === "刷新失败且有下一批";
  store.saveCore({ workspacePath: root, now });
  store.adoptSession("core", target, now);
  store.automatic.configure({ dailyLimit: 1 }, now);
  const enqueue = (commandId: string, time: number) => {
    const { id } = store.insertDelegation({
      assistantId: "core",
      target: { ...target, sessionId: "sess_writer" },
      kind: "send",
      commandId,
      title: commandId,
      createdAt: time,
    });
    store.updateDelegation(id, { status: "completed", settledAt: time }, time);
  };
  enqueue("first", now - 130_000);
  if (two) enqueue("second", now - 61_000);
  if (prior) {
    const batch = store.automatic.claim(now);
    if (!batch || batch === "skipped") throw new Error("missing first report");
    store.automatic.beginSubmission(batch, now);
    store.automatic.finish(batch, "unknown", now);
    now += 24 * 60 * 60_000;
  }
  let fail = true;
  let prepared = false;
  const agent = createZCodeAgentService({
    modelSelectionReadinessSource: { getView: async () => READY_VIEW },
    runSessionOperation: async (_target, operation) => {
      if (fail && phase === "工作区检查失败") throw new Error("unavailable");
      return operation();
    },
  });
  const capability = vi.spyOn(agent, "supportsExtensionInputSource").mockResolvedValue(true);
  if (phase === "输入能力检查失败") capability.mockRejectedValueOnce(new Error("unavailable"));
  vi.spyOn(agent, "readSession").mockResolvedValue({
    runtime: {},
    projection: { pendingPermissions: [], status: "completed" },
  } as never);
  if (phase === "连接失败") getClient.mockRejectedValueOnce(new Error("unavailable"));
  refresh = async () => {
    if (fail) {
      fail = false;
      throw new Error("unavailable");
    }
    return { refreshed: true };
  };
  const task = {
    taskId: target.sessionId,
    hostId: "local",
    workspacePath: root,
    title: "助理",
    archived: false,
    pinned: false,
  };
  const control = createAppControlService({
    sourceServerId: "local",
    projects: {
      readTree: async () => {
        if (fail && prepared && phase === "目标复核失败") throw new Error("unavailable");
        return { projects: [], tasks: [task] };
      },
    },
    agent,
  } as never);
  const sent = vi.spyOn(control.control, "sendToSession");
  const finish = vi.spyOn(store.automatic, "finish");
  const host = createZbotService({
    store: async () => store,
    coreWorkspacePath: join(root, "core"),
    appControl: () => ({ sourceServerId: "local", service: control }),
    plugin: async () => ({ enabled: true }),
    ensureSessionReady: async () => {
      prepared = true;
    },
    models: { onDidChange: () => ({ dispose() {} }) },
    now: () => now,
    logger: { warn: vi.fn(), debug: vi.fn() },
  } as never);
  const commands = () => request.mock.calls.filter(([method]) => method === V4_METHODS.command);
  try {
    await host.resume();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(two ? 2 : 1));
    expect(finish.mock.calls[0]![1]).toBe("deferred");
    expect(finish.mock.calls[0]![3]).toBeUndefined();
    expect(store.automatic.usage(now)).toMatchObject({ used: two ? 1 : 0, skipped: [] });
    if (prior) expect(store.automatic.usage(originalDay).used).toBe(1);
    if (!two) {
      expect(commands()).toHaveLength(0);
      fail = false;
      now += 60_000;
      await host.resume();
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(2));
      expect(sent.mock.calls[1]![1].requestId).toBe(sent.mock.calls[0]![1].requestId);
      expect(finish.mock.calls[1]![0].previouslyReserved).toBe(prior);
      expect(finish.mock.calls[1]![0]).not.toHaveProperty("commandId");
    }
    expect(commands()).toHaveLength(1);
    expect(commands()[0]![1].payload.text).toContain(two ? "second" : "first");
    expect(store.automatic.usage(now)).toMatchObject({ used: prior ? 0 : 1, skipped: [] });
    expect(store.automatic.usage(originalDay).used).toBe(1);
  } finally {
    host.dispose();
    agent.disposeAll();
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

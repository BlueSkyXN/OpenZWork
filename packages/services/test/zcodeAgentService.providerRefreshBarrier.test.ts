import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Emitter } from "@zcode/rpc";
import { SessionControlError } from "@zcode/session-control/contracts";
import type { ModelSelectionView } from "@zcode/provider";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import { V4_METHODS, type CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import { createAppControlService } from "../src/app-control/index.js";
import {
  createHostZbot,
  createZbotService,
  observeZbotCommands,
  ZBOT_PLUGIN_ID,
  ZbotStore,
} from "../src/zbot-openzwork/index.js";
import { createZCodeAgentConnectionScope } from "../src/zcode-agent/zcodeAgentConnectionScope.js";
import { hostCommandDispatch, type HostCommandDispatch } from "../src/zcode-agent/zcodeAgent.js";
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
const STORAGE_STARTUP = {
  schemaVersion: 1,
  attemptId: "test",
  databaseKind: "session",
  databaseId: "fixture",
  elapsedMs: 0,
};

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

const REPORT_LIFECYCLE_PHASES = [
  "协商能力时停用",
  "恢复等待存储时停用",
  "已发出恢复请求后停用",
  "刷新配置时停用",
  "正常",
] as const;
it.each(REPORT_LIFECYCLE_PHASES)(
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
          if (phase === "恢复等待存储时停用")
            protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "checking", sequence: 1 });
        } else if (message.method === zcodeProtocolMethods.sessionLifecycleEnsureReady) {
          activationCount++;
          if (phase === "已发出恢复请求后停用") await disable();
          incoming.fire({ id: message.id, result: { completed: true } });
        } else throw new Error("unexpected lifecycle method");
      },
    });
    const wait = vi.spyOn(protocol.storageStartup, "wait");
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
      if (phase === "恢复等待存储时停用") {
        await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
        expect(protocol.pendingRequestCount).toBe(0);
        await disable();
        protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "ready", sequence: 2 });
      }
      await Promise.allSettled([ensure.mock.results[0]!.value]);
      const commands = () => request.mock.calls.filter(([m]) => m === V4_METHODS.command);
      await vi.waitFor(() => {
        if (phase === "正常") expect(commands()).toHaveLength(1);
        else expect(confirmed).toBe(true);
        expect(store.automatic.usage(Date.now()).used).toBe(phase === "正常" ? 1 : 0);
      });
      expect(activationCount).toBe(
        ["协商能力时停用", "恢复等待存储时停用"].includes(phase) ? 0 : 1,
      );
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

it.each([
  "请求前回收",
  "等待期间回收",
  "就绪后回收",
  "等待期间停用",
  "等待后正常提交",
  "传输报错",
  "无准备信号",
] as const)("OZ-F015 ZB-18/19 以传输层接手跟进请求为界：%s", async (phase) => {
  const incoming = new Emitter<ZCodeProtocolMessage>();
  let sent = 0;
  let pending = false;
  const protocol = new ZCodeProtocolClient({
    kind: "memory",
    onMessage: incoming.event,
    onClose: () => ({ dispose() {} }),
    dispose() {},
    async send(message) {
      if (!("method" in message) || !("id" in message)) throw new Error("expected request");
      if (message.method === V4_METHODS.command) {
        sent++;
        expect(pending).toBe(false);
        if (phase === "传输报错") throw new Error("unavailable");
        incoming.fire({
          id: message.id,
          result: { commandId: "command-sendText", status: "accepted", revisionAtDecision: 1 },
        });
      } else if (message.method === zcodeProtocolMethods.runtimeCapabilities) {
        incoming.fire({ id: message.id, result: {} });
      } else if (message.method === zcodeProtocolMethods.providerRefreshRegistry) {
        incoming.fire({ id: message.id, result: { refreshed: true } });
      } else throw new Error("unexpected method");
    },
  });
  const agent = createZCodeAgentService({
    modelSelectionReadinessSource: { getView: async () => READY_VIEW },
  });
  getClient.mockResolvedValue(protocol);
  if (phase === "无准备信号") {
    const original = protocol.request.bind(protocol);
    vi.spyOn(protocol, "request").mockImplementation((method, ...args) =>
      method === V4_METHODS.command
        ? Promise.reject(new Error("unavailable"))
        : original(method, ...args),
    );
  }
  const params = { workspacePath: root, envelope: command("sendText") };
  const wait = phase.includes("等待") || phase === "就绪后回收";
  let checks = 0;
  let pendingDuringWait: number | undefined;
  const dispatch: HostCommandDispatch = async (send) => {
    checks++;
    if (checks > 1 && phase === "等待期间停用") throw new Error("disabled");
    if (phase === "请求前回收") protocol.dispose();
    if (wait && checks === 1)
      protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "checking", sequence: 1 });
    const response = send();
    if (wait && checks === 1) {
      pendingDuringWait = protocol.pendingRequestCount;
      if (phase !== "等待期间回收")
        protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "ready", sequence: 2 });
      if (phase === "等待期间回收" || phase === "就绪后回收") protocol.dispose();
    }
    return response;
  };
  dispatch.onPreparation = (value) => {
    pending = value;
  };
  hostCommandDispatch.set(params, dispatch);
  try {
    const result = agent.sendConversationCommandV4(params);
    if (phase === "等待后正常提交")
      await expect(result).resolves.toMatchObject({ status: "accepted" });
    else await expect(result).rejects.toThrow();
    if (wait) expect(pendingDuringWait).toBe(0);
    if (phase === "等待后正常提交" || phase === "等待期间停用") expect(checks).toBe(2);
    const reachedTransport = phase === "传输报错" || phase === "等待后正常提交";
    expect(sent).toBe(reachedTransport ? 1 : 0);
    expect(pending).toBe(!reachedTransport && phase !== "无准备信号");
    expect(protocol.pendingRequestCount).toBe(0);
    expect(protocol.pendingOperationRequestCount).toBe(0);
  } finally {
    hostCommandDispatch.delete(params);
    agent.disposeAll();
    protocol.dispose();
    incoming.dispose();
  }
});

it("无回流检查的协议请求在存储等待和传输后均可取消，超时只结算一次", async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => {});
  const protocol = new ZCodeProtocolClient(
    {
      kind: "memory",
      send,
      onMessage: () => ({ dispose() {} }),
      onClose: () => ({ dispose() {} }),
      dispose() {},
    },
    { requireStorageStartup: true, requestTimeoutMs: 100 },
  );
  const timeout = vi.fn();
  protocol.onRequestTimeout(timeout);
  const capabilities = (signal?: AbortSignal) =>
    protocol.request(zcodeProtocolMethods.runtimeCapabilities, {}, undefined, { signal });
  try {
    const before = new AbortController();
    const waiting = capabilities(before.signal);
    await vi.advanceTimersByTimeAsync(200);
    expect(protocol.pendingRequestCount).toBe(0);
    expect(send).not.toHaveBeenCalled();
    before.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "ready", sequence: 1 });
    const after = new AbortController();
    const submitted = capabilities(after.signal);
    expect(protocol.pendingOperationRequestCount).toBe(1);
    after.abort();
    await expect(submitted).rejects.toMatchObject({ name: "AbortError" });
    expect(protocol.pendingRequestCount).toBe(0);
    const expired = expect(capabilities()).rejects.toMatchObject({
      name: "ZCodeProtocolRequestTimeoutError",
    });
    await vi.advanceTimersByTimeAsync(100);
    await expired;
    expect(send).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledOnce();
    expect(protocol.pendingRequestCount).toBe(0);
    expect(protocol.pendingOperationRequestCount).toBe(0);
  } finally {
    protocol.dispose();
    vi.useRealTimers();
  }
});

// OW-P122：准备失败和已发出后断开使用相同的错误，按实际发送次数和委托记录区分。
const dispatchCases = [
  ["项目许可", "刷新时撤销", "forbidden"],
  ["项目许可", "刷新时撤销并报错", "unavailable"],
  ["项目许可", "刷新时取消", "cancelled"],
  ["项目许可", "授权读取失败", "unavailable"],
  ["项目许可", "存储等待时撤销", "forbidden"],
  ["项目许可", "存储等待时撤销并关闭", "unavailable"],
  ["项目许可", "存储等待时取消", "cancelled"],
  ["项目许可", "存储就绪后正常提交", "accepted"],
  ["项目许可", "传输后撤销", "accepted"],
  ["项目许可", "传输后撤销并断开", "unknown"],
  ["普通审批", "刷新时取消", "cancelled"],
  ["普通审批", "刷新时取消并报错", "cancelled"],
  ["普通审批", "仅刷新报错", "unavailable"],
  ["普通审批", "存储等待时取消", "cancelled"],
  ["普通审批", "存储等待时取消并关闭", "cancelled"],
  ["普通审批", "存储就绪后正常提交", "accepted"],
  ["普通审批", "传输后取消", "accepted"],
  ["普通审批", "传输后取消并断开", "unknown"],
  ["普通审批", "无准备信号", "unknown"],
] as const;
const dispatchCommands = dispatchCases.flatMap((row) => [
  ["续办", ...row] as const,
  ["新建", ...row] as const,
]);
it.each(dispatchCommands)("OZ-F015 ZB-45 核心%s：%s，%s", async (kind, approval, phase, code) => {
  const create = kind === "新建";
  const callerSessionId = "sess_core";
  const sessionId = "sess_target";
  const projectId = "test";
  const projects = [{ id: projectId, hostId: "local", deleted: false }];
  const directories = { projectId, workspacePath: root };
  let reserved = false;
  const receipts = vi.fn(async () => (reserved ? [{ sessionId, directories }] : []));
  const agent = create
    ? createZCodeAgentService({
        modelSelectionReadinessSource: { getView: async () => READY_VIEW },
        prepareSessionCreation: async () => {
          reserved = true;
          return { sessionId, additionalDirectories: [] };
        },
      })
    : service;
  const tasks = (create ? [callerSessionId] : [callerSessionId, sessionId]).map((taskId) => ({
    taskId,
    hostId: "local",
    workspacePath: root,
    projectId: null,
  }));
  const control = createAppControlService({
    sourceServerId: "local",
    projects: { readTree: async () => ({ projects, tasks }), readProjects: async () => projects },
    prepareCreation: async () => directories,
    findCreationReceipts: receipts,
    models: {
      getView: async () => ({
        preferredSelection: {
          providerId: "personal",
          modelId: "model",
          options: { reasoningLevel: "low" },
        },
        providers: [
          {
            providerId: "personal",
            config: {},
            models: [
              {
                modelId: "model",
                config: { optionSpecs: { reasoningLevel: { values: ["low"] } } },
              },
            ],
          },
        ],
      }),
    },
    agent,
  } as never);
  const recordCommand = vi.fn();
  const app = observeZbotCommands(
    control,
    () => ({ admitCommand: async () => {}, recordCommand }),
    (error) => {
      throw error;
    },
  );
  const controller = new AbortController();
  let allowed = true;
  let refreshed = false;
  const context = await app.bind({
    workspacePath: root,
    callerSessionId,
    connectionId: "assistant",
    sourceServerId: "local",
    signal: controller.signal,
    assertCurrent() {},
    ...(approval === "项目许可"
      ? {
          async assertDispatchPermit() {
            if (!allowed) throw new SessionControlError("forbidden", "grant revoked");
            if (refreshed && phase === "授权读取失败") throw new Error("grant unavailable");
          },
        }
      : {}),
  });
  refresh = async () => {
    refreshed = true;
    if (phase.startsWith("刷新时撤销")) allowed = false;
    if (phase.startsWith("刷新时取消")) controller.abort();
    if (phase.endsWith("报错")) throw new Error("disconnected");
    return { refreshed: true };
  };
  const incoming = new Emitter<ZCodeProtocolMessage>();
  const wire: CommandEnvelope[] = [];
  const protocol = new ZCodeProtocolClient({
    kind: "memory",
    onMessage: incoming.event,
    onClose: () => ({ dispose() {} }),
    dispose() {},
    async send(message) {
      if (!("id" in message) || !("method" in message)) throw new Error("expected command");
      const envelope = message.params as CommandEnvelope;
      wire.push(envelope);
      if (phase.startsWith("传输后撤销")) allowed = false;
      if (phase.startsWith("传输后取消")) controller.abort();
      if (phase.endsWith("断开")) throw new Error("disconnected");
      const input = { delivery: "queue", inputId: "i" };
      incoming.fire({
        id: message.id,
        result: {
          commandId: envelope.commandId,
          status: "accepted",
          revisionAtDecision: 1,
          result: create
            ? { type: "createSession", sessionId, input }
            : { type: "inputAccepted", ...input },
        },
      });
    },
  });
  const respond = request.getMockImplementation()!;
  request.mockImplementation((method, params, schema, options) => {
    if (method !== V4_METHODS.command) return respond(method, params, schema, options);
    if (phase === "无准备信号") return Promise.reject(new Error("disconnected"));
    return protocol.request(method, params, schema, options);
  });
  const wait = vi.spyOn(protocol.storageStartup, "wait");
  const waiting = phase.startsWith("存储");
  try {
    if (waiting)
      protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "checking", sequence: 1 });
    const input = { requestId: "r", prompt: "核验" };
    const submission = create
      ? app.control.createSession(context, {
          ...input,
          project: { kind: "app", projectId, sourceServerId: "local" },
        })
      : app.control.sendToSession(context, { ...input, sessionId });
    if (waiting) {
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      expect(protocol.pendingRequestCount).toBe(0);
      if (phase.startsWith("存储等待时撤销")) allowed = false;
      if (phase.startsWith("存储等待时取消")) controller.abort();
      if (phase.endsWith("关闭")) protocol.dispose();
      else protocol.storageStartup.accept({ ...STORAGE_STARTUP, phase: "ready", sequence: 2 });
    }
    const tracked = code === "accepted" || code === "unknown";
    if (tracked)
      await expect(submission).resolves.toMatchObject({
        [create ? "firstInput" : "admission"]: code,
      });
    else await expect(submission).rejects.toMatchObject({ code });
    expect(refreshed).toBe(true);
    expect(wire).toHaveLength(tracked && phase !== "无准备信号" ? 1 : 0);
    expect(recordCommand).toHaveBeenCalledTimes(tracked ? 1 : 0);
    if (wire.length)
      expect(recordCommand.mock.calls[0]?.[0].result.operation).toMatchObject({
        commandId: wire[0]!.commandId,
        sessionId,
      });
    if (create) {
      expect(reserved).toBe(true);
      expect(receipts).toHaveBeenCalledTimes(code === "unknown" ? 2 : 1);
    }
    expect(protocol.pendingRequestCount).toBe(0);
  } finally {
    if (create) agent.disposeAll();
    protocol.dispose();
    incoming.dispose();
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

it("OW-P122：forkSession 在配置刷新期间被取消时于发送前拦截，不创建孤立分叉会话", async () => {
  const callerSessionId = "sess_core";
  const sessionId = "sess_target";
  const tasks = [callerSessionId, sessionId].map((taskId) => ({
    taskId,
    hostId: "local",
    workspacePath: root,
    projectId: null,
  }));
  const reserveFork = vi.fn(async () => {});
  let emitFrame: ((wire: unknown) => void) | undefined;
  const forkSnapshot = {
    protocolVersion: 1,
    sessionId,
    logEpoch: "epoch-1",
    seq: 1,
    revision: 1,
    control: {
      phase: "completedSuccess",
      sessionEnded: false,
      canStop: false,
      stopState: "idle",
      stopTargetKind: "unknown",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: {
      fork: { allowed: true },
      compact: { allowed: false, reasonCode: "noHistory" },
      switchModelConfig: { allowed: true },
      setFollowupMode: { allowed: true },
      queueEdit: { allowed: true },
      sendQueuedNow: { allowed: false, reasonCode: "emptyQueue" },
      pauseGoal: { allowed: false, reasonCode: "noGoalToPause" },
      resumeGoal: { allowed: false, reasonCode: "noGoalToResume" },
    },
    inputRouting: { mode: "startNow" },
    meta: { title: "", titleSource: "default" },
    config: {
      provider: "personal",
      model: "model",
      thought: "low",
      followupMode: "queue",
      mode: "build",
    },
    usage: {
      contextWindow: null,
      cumulative: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    rows: {
      window: [
        {
          rowId: 1,
          entityId: "entity-1",
          turnId: "turn-1",
          createdAt: 1,
          createdAtSeq: 1,
          kind: "assistantText",
          state: "complete",
          text: "ok",
          actions: { canFork: true },
        },
      ],
      totalCount: 1,
      firstRowId: 1,
    },
  };
  const agent = Object.assign(Object.create(service), {
    onDynamicConversationFrame: () => (listener: (wire: unknown) => void) => {
      emitFrame = listener;
      return { dispose: () => undefined };
    },
    onAgentRuntimeRestarted: () => ({ dispose: () => undefined }),
    subscribeConversationV4: vi.fn(async () => {
      queueMicrotask(() =>
        emitFrame?.({
          wireVersion: 1,
          kind: "complete",
          deliveryKind: "initial",
          logicalFrameId: "frame-1",
          logicalFrameOrdinal: 1,
          topic: `conversation/${sessionId}`,
          subscriptionId: "sub-fork",
          frame: {
            topic: `conversation/${sessionId}`,
            subscriptionId: "sub-fork",
            fromSeq: 0,
            toSeq: 1,
            sentAt: 1,
            payload: { kind: "snapshot", snapshot: forkSnapshot },
          },
        }),
      );
      return { ack: { subscriptionId: "sub-fork", logEpoch: "epoch-1" } };
    }),
    unsubscribeConversationV4: vi.fn(async () => {}),
    sendConversationCommandV4: (params: Parameters<typeof service.sendConversationCommandV4>[0]) =>
      service.sendConversationCommandV4(params),
  });
  const control = createAppControlService({
    sourceServerId: "local",
    projects: { readTree: async () => ({ projects: [], tasks }), readProjects: async () => [] },
    reserveFork,
    agent,
  } as never);
  const controller = new AbortController();
  const context = await control.bind({
    workspacePath: root,
    callerSessionId,
    connectionId: "assistant",
    sourceServerId: "local",
    signal: controller.signal,
    assertCurrent() {},
  });
  refresh = async () => {
    controller.abort();
    return { refreshed: true };
  };
  await expect(
    control.control.forkSession(context, {
      session: { kind: "app", sourceServerId: "local", workspacePath: root, sessionId },
      atMessage: "entity-1",
      requestId: "fork-cancel-1",
    }),
  ).rejects.toMatchObject({ code: "cancelled" });
  expect(request.mock.calls.filter(([method]) => method === V4_METHODS.command)).toHaveLength(0);
  expect(reserveFork).not.toHaveBeenCalled();
});

it("OZ-F015：本人返工恢复目标会话时携带 hostCommandDispatch，协商能力期间跨窗口停用不发出恢复请求", async () => {
  const store = await ZbotStore.open(join(getAppConfigDir(), "zbot.sqlite"), join(root, "backup"));
  const target = { workspacePath: root, sourceServerId: "local", sessionId: "sess_revision" };
  const { id } = store.insertDelegation({
    assistantId: "core",
    target,
    commandId: "original",
    kind: "send",
    title: "初版",
    createdAt: 1,
  });
  store.updateDelegation(id, { status: "completed", settledAt: 2 }, 2);
  let enabled = true;
  let activationCount = 0;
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
        await peer.service.setEnabled(false);
        incoming.fire({ id: message.id, result: { sessionLifecycleWorkspace: true } });
      } else if (message.method === zcodeProtocolMethods.sessionLifecycleEnsureReady) {
        activationCount++;
        incoming.fire({ id: message.id, result: { completed: true } });
      }
    },
  });
  Object.assign(client, { sessionLifecycle: protocol.sessionLifecycle });
  vi.spyOn(service, "readSession").mockResolvedValue({
    runtime: {},
    projection: { pendingPermissions: [], status: "completed" },
  } as never);
  const task = {
    taskId: target.sessionId,
    hostId: "local",
    workspacePath: root,
    title: "Notes",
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
    await expect(
      owner.service.requestRevision({
        delegationId: id,
        requestId: "rev-1",
        text: "再改一处",
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/cancelled|unavailable/) });
    expect(activationCount).toBe(0);
    expect(request.mock.calls.filter(([m]) => m === V4_METHODS.command)).toHaveLength(0);
  } finally {
    owner.dispose();
    peer.dispose();
    protocol.dispose();
    store.close();
  }
});

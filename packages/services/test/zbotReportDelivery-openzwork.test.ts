// OZ-F015：真实回流循环与 AppControl，用两个临时台账连接检查恢复、派发和额度的顺序。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionControlError } from "@zcode/session-control/contracts";
import { createAppControlService } from "../src/app-control/index.js";
import {
  createZbotService,
  ZbotStore,
  ZBOT_PLUGIN_ID,
  type ZbotServiceInstance,
} from "../src/zbot-openzwork/index.js";

let root: string;
let db: ZbotStore;
let peer: ZbotStore;
let service: ZbotServiceInstance;
let clock: number;
const core = { sourceServerId: "local", workspacePath: "/assistant", sessionId: "sess_core" };
const minute = 60_000;
const usage = () => peer.automatic.usage(clock);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-auto-"));
  const open = () => ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
  db = await open();
  peer = await open();
  clock = new Date(2026, 10, 1, 12).getTime();
  db.saveCore({ workspacePath: core.workspacePath, now: clock - minute });
  db.adoptSession("core", core, clock - minute);
  db.automatic.configure({ dailyLimit: 1 }, clock);
  const { id } = db.insertDelegation({
    assistantId: "core",
    reportTo: core,
    kind: "send",
    title: "交付",
    commandId: "original",
    target: { ...core, workspacePath: "/writer", sessionId: "sess_writer" },
    createdAt: clock - minute,
  });
  db.updateDelegation(
    id,
    { status: "completed", settledAt: clock - minute, preview: "结果" },
    clock - minute,
  );
});
afterEach(async () => {
  service?.dispose();
  db.close();
  peer.close();
  await rm(root, { recursive: true, force: true });
});

function setup() {
  const state = { enabled: true, visible: true, ready: false };
  const usageAtStart: number[] = [];
  const ensure = vi.fn(async () => {
    usageAtStart.push(usage().used);
    state.ready = true;
  });
  const submit = vi.fn(async ({ envelope }: { envelope: { commandId: string } }) =>
    state.ready
      ? {
          status: "accepted",
          result: { type: "inputAccepted", delivery: "startNow", inputId: envelope.commandId },
        }
      : { status: "rejected", reasonCode: "proto.sessionNotFound" },
  );
  const capability = vi.fn(async () => true);
  const read = vi.fn(async () => ({
    runtime: {},
    projection: { pendingPermissions: [], status: "completed" },
  }));
  const row = {
    taskId: core.sessionId,
    workspacePath: core.workspacePath,
    title: "助理",
    archived: false,
    pinned: false,
    hostId: core.sourceServerId,
  };
  const app = createAppControlService({
    sourceServerId: "local",
    projects: { readTree: async () => ({ projects: [], tasks: state.visible ? [row] : [] }) },
    agent: {
      sendConversationCommandV4: submit,
      supportsExtensionInputSource: capability,
      readSession: read,
    },
  } as never);
  const finish = vi.spyOn(db.automatic, "finish");
  service = createZbotService({
    store: async () => db,
    coreWorkspacePath: join(root, "core"),
    plugin: async () => ({ enabled: state.enabled }),
    appControl: () => ({ sourceServerId: "local", service: app }),
    ensureSessionReady: ensure,
    models: { onDidChange: () => ({ dispose() {} }) },
    now: () => clock,
    logger: { warn: vi.fn(), debug: vi.fn() },
  } as never);
  return { state, ensure, submit, finish, app, read, capability, usageAtStart };
}
function consumeLimit() {
  return peer.automatic.beginSchedule(
    { runId: "schedule", automationId: "a", scheduledAt: clock, title: "定时" },
    true,
    clock,
  );
}
function rebind() {
  peer.releaseSession("core", core.sessionId, clock);
  peer.adoptSession("core", { ...core, sessionId: "sess_replacement" }, clock);
}

it("ZB-03/42 冷重启只恢复原助理，准备不计费，提交前预占，重入只送一次", async () => {
  const h = setup();
  const gate = Promise.withResolvers<void>();
  const prepare = h.ensure.getMockImplementation()!;
  h.ensure.mockImplementationOnce(async () => {
    await gate.promise;
    await prepare();
  });
  try {
    await service.resume();
    await vi.waitFor(() => expect(h.ensure).toHaveBeenCalledWith(core));
    await service.resume();
    expect(h.submit).not.toHaveBeenCalled();
    expect(usage().used).toBe(0);
    expect(peer.automatic.claim(clock)).toBeUndefined();
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalledOnce());
  expect(h.ensure).toHaveBeenCalledOnce();
  expect(h.usageAtStart).toEqual([0]);
  expect(h.submit).toHaveBeenCalledOnce();
  expect(h.submit.mock.calls[0]![0]).toMatchObject({
    envelope: {
      type: "sendText",
      sessionId: core.sessionId,
      payload: {
        requestedDelivery: "queue",
        source: { kind: "extension", pluginId: ZBOT_PLUGIN_ID },
        text: expect.stringContaining("结果"),
      },
    },
  });
  expect(usage().used).toBe(1);
  expect(peer.automatic.nextDue()).toBeUndefined();
});

it("ZB-19 恢复失败不预占也不换号，下次只提交原批次", async () => {
  const h = setup();
  h.ensure.mockRejectedValueOnce(new Error("runtime unavailable"));
  await service.resume();
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalledOnce());
  expect(h.submit).not.toHaveBeenCalled();
  expect(usage().used).toBe(0);
  const first = h.finish.mock.calls[0]![0];
  clock += minute;
  await service.resume();
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalledTimes(2));
  expect(h.finish.mock.calls[1]![0]).toMatchObject({ id: first.id, requestId: first.requestId });
  expect(h.submit).toHaveBeenCalledOnce();
  expect(usage().used).toBe(1);
});

it.each([
  "失权",
  "已满",
  "核对时换绑",
  "核对时停用",
  "准备时换绑",
  "准备时失权",
  "准备时额度被占",
  "准备时停用",
  "输入能力核对时停用",
  "输入能力核对时换绑",
] as const)("ZB-19/43 阻断过期回流：%s", async (when) => {
  const h = setup();
  if (when === "失权") h.state.visible = false;
  if (when === "已满") expect(consumeLimit()).toBe("allowed");
  const read = h.read.getMockImplementation()!;
  h.read.mockImplementationOnce(async () => {
    if (when === "核对时换绑") rebind();
    if (when === "核对时停用") h.state.enabled = false;
    return read();
  });
  h.ensure.mockImplementationOnce(async () => {
    if (when === "准备时换绑") rebind();
    if (when === "准备时停用") h.state.enabled = false;
    if (when === "准备时失权") h.state.visible = false;
    if (when === "准备时额度被占") consumeLimit();
    h.state.ready = true;
  });
  h.capability.mockImplementationOnce(async () => {
    if (when === "输入能力核对时停用") h.state.enabled = false;
    if (when === "输入能力核对时换绑") rebind();
    return true;
  });
  await service.resume();
  const full = when === "已满" || when === "准备时额度被占";
  await vi.waitFor(() => {
    if (full) expect(usage().skipped).toHaveLength(1);
    else if (when === "核对时停用" || when === "准备时停用") expect(h.state.enabled).toBe(false);
    else expect(h.finish).toHaveBeenCalled();
  });
  expect(h.ensure).toHaveBeenCalledTimes(
    when.startsWith("准备") || when.startsWith("输入") ? 1 : 0,
  );
  expect(h.submit).not.toHaveBeenCalled();
  expect(usage().used).toBe(full ? 1 : 0);
});

it("过期租约不能预占或派发，接手方保留同一请求", async () => {
  const h = setup();
  let next: unknown;
  h.ensure.mockImplementationOnce(async () => {
    clock += 2 * minute;
    next = peer.automatic.claim(clock);
  });
  await service.resume();
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalled());
  expect(next).toMatchObject({ requestId: h.finish.mock.calls[0]![0].requestId });
  expect(usage().used).toBe(0);
  expect(h.submit).not.toHaveBeenCalled();
});

it("目标属于另一台主机时不启动本机同名会话", async () => {
  const other = { ...core, sourceServerId: "other" };
  peer.releaseSession("core", core.sessionId, clock);
  peer.adoptSession("core", other, clock);
  const { id } = peer.insertDelegation({
    assistantId: "core",
    reportTo: other,
    kind: "send",
    title: "另一台主机",
    commandId: "other",
    target: { ...other, workspacePath: "/writer", sessionId: "sess_writer" },
    createdAt: clock - minute,
  });
  peer.updateDelegation(id, { status: "completed", settledAt: clock - minute }, clock - minute);
  const h = setup();
  await service.resume();
  await vi.waitFor(() => expect(peer.automatic.nextDue()).toBeUndefined());
  expect(h.ensure).not.toHaveBeenCalled();
  expect(h.submit).not.toHaveBeenCalled();
  expect(usage().used).toBe(0);
});

it("丢失派发回调的简化端口仍须经过预占，不能与定时争用同一名额", async () => {
  const h = setup();
  const used: number[] = [];
  const send = vi.spyOn(h.app.control, "sendToSession").mockImplementation(async () => {
    used.push(usage().used);
    return {
      admission: "accepted",
      delivery: "start_now",
      operation: { commandId: "delivered" },
    } as never;
  });
  await service.resume();
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalled());
  expect(send).toHaveBeenCalledOnce();
  expect(used).toEqual([1]);
  expect(consumeLimit()).toBe("limit");
  expect(usage().used).toBe(1);
});

it("通过派发检查后才失去响应，接纳未知时不退还原批次预占", async () => {
  const h = setup();
  h.submit.mockRejectedValueOnce(new SessionControlError("unavailable", "receipt lost"));
  await service.resume();
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalled());
  expect(h.submit).toHaveBeenCalledOnce();
  expect(usage().used).toBe(1);
  clock += minute;
  expect(peer.automatic.claim(clock)).toMatchObject({
    requestId: h.finish.mock.calls[0]![0].requestId,
    previouslyReserved: true,
  });
});

it.each(["已撤回", "接纳未知", "其他窗口接手", "Host 已关闭"] as const)(
  "ZB-42 等待同号回执时停用，只结算仍属原认领者的明确取消：%s",
  async (mode) => {
    const h = setup();
    const prior = peer.automatic.claim(clock);
    if (!prior || prior === "skipped") throw new Error("missing batch");
    // 模拟 CLI 已接收，Host 尚未来得及记下命令编号就退出。
    expect(peer.automatic.beginSubmission(prior, clock)).toBe(true);
    clock += 2 * minute;
    const receipt = Promise.withResolvers<void>();
    const send = vi.spyOn(h.app.control, "sendToSession").mockImplementation(async () => {
      await receipt.promise;
      return {
        admission: mode === "接纳未知" ? "unknown" : "rejected",
        reason: mode === "接纳未知" ? undefined : "fault.command.inputCancelled",
        operation: { commandId: "original-report" },
      } as never;
    });
    try {
      await service.resume();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0]![1].requestId).toBe(prior.requestId);
      h.state.enabled = false;
      expect(await service.getOverview()).toMatchObject({ enabled: false });
      if (mode === "其他窗口接手") {
        clock += 2 * minute;
        expect(peer.automatic.claim(clock)).toMatchObject({ requestId: prior.requestId });
      }
      if (mode === "Host 已关闭") service.dispose();
    } finally {
      receipt.resolve();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send).toHaveBeenCalledOnce();
    expect(h.ensure).not.toHaveBeenCalled();
    if (mode === "已撤回") {
      expect(usage().used).toBe(0);
      expect(peer.automatic.nextDue()).toBeUndefined();
      expect(consumeLimit()).toBe("allowed");
    } else {
      expect(usage().used).toBe(1);
      expect(peer.automatic.nextDue()).toBeDefined();
      if (mode === "Host 已关闭") expect(h.finish).not.toHaveBeenCalled();
    }
  },
);

it.each(["撤回", "排队", "回执丢失"] as const)("ZB-42 %s 时不为核账额外恢复实例", async (mode) => {
  const h = setup();
  const prior = peer.automatic.claim(clock);
  if (!prior || prior === "skipped") throw new Error("missing batch");
  peer.automatic.beginSubmission(prior, clock);
  peer.automatic.finish(prior, "unknown", clock, mode === "回执丢失" ? undefined : "pending");
  const wait = vi.spyOn(h.app.control, "waitSessions").mockResolvedValue({
    operations: [
      {
        operation: {
          commandId: "pending",
          sessionId: core.sessionId,
          session: { ...core, kind: "app" },
        },
        ...(mode === "撤回"
          ? { status: "failed", reason: "fault.command.inputCancelled" }
          : { status: "queued" }),
      },
    ],
  } as never);
  const send = vi.spyOn(h.app.control, "sendToSession").mockResolvedValue({
    admission: "unknown",
    operation: { commandId: "pending" },
  } as never);
  clock += minute;
  await service.resume();
  await vi.waitFor(() => expect(h.finish).toHaveBeenCalled());
  expect(wait).toHaveBeenCalledTimes(mode === "回执丢失" ? 0 : 1);
  expect(send).toHaveBeenCalledTimes(mode === "回执丢失" ? 1 : 0);
  if (mode === "回执丢失") expect(send.mock.calls[0]![1].requestId).toBe(prior.requestId);
  expect(h.ensure).not.toHaveBeenCalled();
  expect(usage().used).toBe(mode === "撤回" ? 0 : 1);
});

it.each([
  ["fault.command.executionFailed", "rejected", 0, true],
  ["proto.sessionNotResident", "rejected", 0, true],
  ["proto.payloadTooLarge", "cancelled", 0, false],
  ["proto.invalidPayload", "cancelled", 0, false],
  [undefined, "accepted", 1, false],
] as const)(
  "ZB-42 回查命令账本按前置失败码区分重试、终止与已进入回合：%s",
  async (reason, expectedOutcome, expectedUsed, keepsDue) => {
    const h = setup();
    const prior = peer.automatic.claim(clock);
    if (!prior || prior === "skipped") throw new Error("missing batch");
    peer.automatic.beginSubmission(prior, clock);
    peer.automatic.finish(prior, "unknown", clock, "pending-cmd");
    vi.spyOn(h.app.control, "waitSessions").mockResolvedValue({
      operations: [
        {
          operation: {
            commandId: "pending-cmd",
            sessionId: core.sessionId,
            session: { ...core, kind: "app" },
          },
          status: "failed",
          ...(reason ? { reason } : {}),
        },
      ],
    } as never);
    clock += minute;
    await service.resume();
    await vi.waitFor(() => expect(h.finish).toHaveBeenCalled());
    expect(h.finish.mock.calls[0]![1]).toBe(expectedOutcome);
    expect(usage().used).toBe(expectedUsed);
    if (keepsDue) expect(peer.automatic.nextDue()).toBeDefined();
    else expect(peer.automatic.nextDue()).toBeUndefined();
  },
);

it("ZB-42 Host 已关闭时，准备阶段失败不再向 zbot.sqlite 写回 deferred", async () => {
  const h = setup();
  const gate = Promise.withResolvers<void>();
  h.ensure.mockImplementationOnce(async () => {
    await gate.promise;
    throw new SessionControlError("cancelled", "host closed");
  });
  try {
    await service.resume();
    await vi.waitFor(() => expect(h.ensure).toHaveBeenCalledOnce());
    service.dispose();
  } finally {
    gate.resolve();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(h.finish).not.toHaveBeenCalled();
});

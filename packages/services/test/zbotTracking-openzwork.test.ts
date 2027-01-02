// OZ-F015：用受控回执驱动 Host 跟进循环，两个 SQLite 连接模拟两个窗口。
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppSessionControl } from "@zcode/session-control/app";
import { createOperationFeed, createTestPorts } from "@zcode/session-control/testing";
import {
  SessionControlError,
  type AppSessionRef,
  type OperationSnapshot,
} from "@zcode/session-control/contracts";
import {
  createZbotDelegationTracker,
  type ZbotTrackerPorts,
} from "../src/zbot-openzwork/tracking.js";
import { ZbotStore } from "../src/zbot-openzwork/store.js";
import { bindZbotReportSender } from "../src/zbot-openzwork/report-delivery.js";

type Snapshot = OperationSnapshot<AppSessionRef>;
type Target = { session: AppSessionRef; commandId: string };
type Query = { operations: Target[]; timeoutMs: number };
type Wait = (
  ctx: { signal: AbortSignal },
  query: Query,
) => Promise<{
  status: string;
  operations: Snapshot[];
}>;
let root: string;
let store: ZbotStore;
const trackers: ReturnType<typeof createZbotDelegationTracker>[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-tracking-"));
  store = await ZbotStore.open(join(root, "zbot.sqlite"), root);
});
afterEach(async () => {
  for (const tracker of trackers.splice(0)) tracker.dispose();
  await nextTurn();
  store.close();
  await rm(root, { recursive: true, force: true });
});

function delegate(name: string, status: "needs_attention" | "running" = "needs_attention") {
  const id = store.insertDelegation({
    assistantId: "core",
    kind: "send",
    title: name,
    createdAt: 1,
    commandId: name,
    target: { sourceServerId: "local", workspacePath: "/project", sessionId: "sess_" + name },
  }).id;
  store.updateDelegation(id, {
    status,
    attention: status === "needs_attention" ? { kind: "approval" } : null,
  });
  return id;
}

function snapshot(op: Target, status: Snapshot["status"], revision = 1, epoch = "e"): Snapshot {
  return {
    operation: { ...op, sessionId: op.session.sessionId },
    epoch,
    revision,
    status,
    ...(status === "needs_attention" ? { attention: { kind: "approval" } as const } : {}),
  };
}

function observe(waitSessions: Wait, db = store, extra: Partial<ZbotTrackerPorts> = {}) {
  const tracker = createZbotDelegationTracker({
    store: async () => db,
    enabled: async () => true,
    readCommandReply: async () => "done",
    now: Date.now,
    pollMs: 30_000,
    logger: { warn: vi.fn(), debug: vi.fn() },
    onChanged: vi.fn(),
    onReportWake: vi.fn(),
    client: async (_write, signal) => ({
      handle: { sourceServerId: "local", service: { control: { waitSessions } } } as never,
      context: { caller: "client", signal } as never,
    }),
    ...extra,
  });
  trackers.push(tracker);
  return { tracker, refresh: () => tracker.refreshAttention(db) };
}

it.each([
  ["总览", "forbidden"],
  ["后台", "forbidden"],
  ["总览", "ENOENT"],
  ["后台", "session_unavailable"],
])("%s 隔离 %s 目标，并复核第 101 项之后的委托", async (mode, fault) => {
  const removed = delegate("0");
  const live = Array.from({ length: 103 }, (_, i) => delegate(String(i + 1)));
  const sizes: number[] = [];
  const ports = createTestPorts("app", {
    kind: "app",
    sourceServerId: "local",
    workspacePath: "/project",
    sessionId: "sess_caller",
  });
  const control = createAppSessionControl({
    ...ports.app,
    access: {
      authorize: async (ctx, req) => {
        if (req.session?.sessionId === "sess_0" && fault === "forbidden")
          throw new SessionControlError("forbidden", "removed");
        return ports.app.access.authorize(ctx, req);
      },
    },
    observations: {
      open: async (_ctx, op) => {
        if (op.commandId === "0") throw Object.assign(new Error(fault), { code: fault });
        return createOperationFeed(snapshot(op, "completed"));
      },
    },
  });
  const { refresh, tracker } = observe(async ({ signal }, query) => {
    sizes.push(query.operations.length);
    return control.waitSessions({ ...ports.context, signal }, { ...query, mode: "any" });
  });
  if (mode === "总览") await refresh();
  else {
    tracker.ensure();
    await vi.waitFor(() => expect(store.openDelegations()).toHaveLength(1));
  }
  expect(store.getDelegation(removed)?.status).toBe("needs_attention");
  expect(live.map((id) => store.getDelegation(id)?.status)).toEqual(live.map(() => "completed"));
  expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
});

it("ZB-45 撤回目标输入后，跟进保留执行前取消的事实，不把同批的其他失败当作撤回", async () => {
  const reasons = new Map([
    ["withdrawn", "fault.command.inputCancelled"],
    ["restart", "fault.command.inputDiscardedOnRestart"],
    ["unavailable", "modelUnavailable"],
  ]);
  const ids = [...reasons.keys()].map((name) => delegate(name));
  const recipient = { sourceServerId: "local", workspacePath: "/assistant", sessionId: "core" };
  store.saveCore({ workspacePath: recipient.workspacePath, projectId: "p", now: 1 });
  store.adoptSession("core", recipient, 1);
  const readCommandReply = vi.fn();
  await observe(
    async (_ctx, query) => ({
      status: "completed",
      operations: query.operations.map((op) => ({
        ...snapshot(op, "failed"),
        reason: reasons.get(op.commandId),
      })),
    }),
    store,
    { readCommandReply, now: () => 2 },
  ).refresh();
  expect(readCommandReply).not.toHaveBeenCalled();
  expect(store.openDelegations()).toHaveLength(0);
  for (const id of ids) {
    const row = store.getDelegation(id)!;
    expect(row.status).toBe("failed");
    expect(row.attention).toBeUndefined();
    expect(row.preview).toBeUndefined();
  }
  const batch = store.automatic.claim(60_002);
  if (!batch || batch === "skipped") throw new Error("missing report");
  expect(batch.events).toEqual(
    [...reasons.keys()].map((name) => ({
      title: name,
      commandId: name,
      sessionId: "sess_" + name,
      status: "failed",
      ...(name === "withdrawn" ? { detail: expect.stringContaining("执行前已取消") } : {}),
    })),
  );
  expect(store.automatic.beginSubmission(batch, 60_002)).toBe(true);
  store.automatic.finish(batch, "unknown", 60_002);
  const peer = await ZbotStore.open(join(root, "zbot.sqlite"), root);
  try {
    expect(peer.automatic.claim(120_002)).toMatchObject({
      requestId: batch.requestId,
      events: batch.events,
    });
  } finally {
    peer.close();
  }
});

it.each(["cancelled", "unavailable"] as const)("AppControl 整体 %s 时只查询一次", async (code) => {
  delegate("a");
  delegate("b");
  const wait = vi.fn<Wait>(async () => {
    throw new SessionControlError(code, "Host closed");
  });
  await observe(wait).refresh();
  expect(wait).toHaveBeenCalledTimes(1);
  expect(store.openDelegations()).toHaveLength(2);
});

it.each(["同代际", "换代际"])("两个 Host 的旧快照迟到时保留已写入的提问（%s）", async (mode) => {
  const id = delegate("target");
  const second = await ZbotStore.open(join(root, "zbot.sqlite"), root);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await observe(async (_ctx, query) => ({
      status: "completed",
      operations: [snapshot(query.operations[0]!, "needs_attention", 3)],
    })).refresh();
    const stale = observe(async (_ctx, q) => {
      entered.resolve();
      await release.promise;
      return { status: "timed_out", operations: [snapshot(q.operations[0]!, "running", 5)] };
    });
    const pending = stale.refresh();
    await entered.promise;
    const current = observe(
      async (_ctx, q) => ({
        status: "completed",
        operations: [
          {
            ...snapshot(
              q.operations[0]!,
              "needs_attention",
              mode === "同代际" ? 6 : 1,
              mode === "同代际" ? "e" : "new",
            ),
            attention: { kind: "question" },
          },
        ],
      }),
      second,
    );
    await current.refresh();
    release.resolve();
    await pending;
    expect(store.getDelegation(id)).toMatchObject({
      status: "needs_attention",
      attention: { kind: "question" },
    });
  } finally {
    release.resolve();
    second.close();
  }
});

it("解除待处理会取消另一个目标的长等待并重新订阅", async () => {
  const a = delegate("A");
  delegate("B", "running");
  let status: Snapshot["status"] = "needs_attention";
  let revision = 1;
  const firstWait = Promise.withResolvers<void>();
  const waits: string[][] = [];
  const { tracker, refresh } = observe(async ({ signal }, query) => {
    if (query.timeoutMs) {
      waits.push(query.operations.map((o) => o.commandId));
      firstWait.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { status: "cancelled", operations: [] };
    }
    return {
      status: "completed",
      operations: query.operations.map((op) =>
        snapshot(op, op.commandId === "A" ? status : "running", revision),
      ),
    };
  });
  tracker.ensure();
  await firstWait.promise;
  status = "running";
  revision++;
  await refresh();
  await nextTurn();
  expect(store.getDelegation(a)?.status).toBe("running");
  expect(waits[0]).toEqual(["B"]);
  expect(waits[1]?.sort()).toEqual(["A", "B"]);
});

it("未知命令按间隔复查，不连续开启观察", async () => {
  delegate("lost", "running");
  let rounds = 0;
  let reads = 0;
  const { tracker } = observe(
    async (_ctx, q) => {
      reads++;
      return { status: "unknown", operations: q.operations.map((op) => snapshot(op, "unknown")) };
    },
    store,
    { enabled: async () => ++rounds <= 6 },
  );
  tracker.ensure();
  await nextTurn();
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThanOrEqual(2);
  expect(rounds).toBe(1);
});

it("每轮到期和销毁都释放等待信号上的监听器", async () => {
  delegate("waiting");
  const signals: AbortSignal[] = [];
  const wait: Wait = async ({ signal }, q) => {
    signals.push(signal);
    return {
      status: "completed",
      operations: q.operations.map((op) => snapshot(op, "needs_attention")),
    };
  };
  const { tracker } = observe(wait, store, { pollMs: 1 });
  tracker.ensure();
  await vi.waitFor(() => expect(signals.length).toBeGreaterThan(15));
  const listeners = () =>
    [...new Set(signals)].reduce(
      (total, signal) => total + getEventListeners(signal, "abort").length,
      0,
    );
  expect(listeners()).toBeLessThanOrEqual(1);
  tracker.dispose();
  await nextTurn();
  expect(listeners()).toBe(0);
});

it("打开旧库后首次复核推进旧委托，重复打开保留已确认的版本和回流批次", async () => {
  const id = delegate("legacy");
  const recipient = {
    sourceServerId: "local",
    workspacePath: "/assistant",
    sessionId: "sess_core",
  };
  store.saveCore({ workspacePath: recipient.workspacePath, projectId: "p", now: 1 });
  store.adoptSession("core", recipient, 1);
  store.updateDelegation(id, { status: "running" }, 1);
  const due = store.automatic.nextDue();
  const file = join(root, "zbot.sqlite");
  store.close();
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "ALTER TABLE zbot_delegations DROP COLUMN observed_epoch; ALTER TABLE zbot_delegations DROP COLUMN observed_revision; ALTER TABLE zbot_delegations DROP COLUMN report_detached",
    );
    db.prepare("DELETE FROM schema_migration WHERE id=?").run("0006_zbot_observation_version");
    db.prepare("DELETE FROM schema_migration WHERE id=?").run("0008_zbot_detach_reports");
  } finally {
    db.close();
  }
  store = await ZbotStore.open(file, root);
  expect(store.getDelegation(id)?.status).toBe("running");
  expect(store.automatic.nextDue()).toBe(due);
  const apply = (
    status: "needs_attention" | "running",
    revision: number,
    previousEpoch: string | null,
  ) => store.updateDelegation(id, { status }, 2, { previousEpoch, epoch: "e", revision });
  expect(apply("needs_attention", 8, null)).toBe(true);
  expect(store.automatic.nextDue()).toBe(2);
  store.close();
  store = await ZbotStore.open(file, root);
  expect(apply("running", 7, "e")).toBe(false);
  expect(store.getDelegation(id)?.status).toBe("needs_attention");
});

it("启用请求到达旧的停用检查期间也会接管未结束委托", async () => {
  const id = delegate("enable", "running");
  const firstCheck = Promise.withResolvers<boolean>(),
    entered = Promise.withResolvers<void>();
  let checks = 0;
  const { tracker } = observe(
    async (_ctx, q) => ({
      status: "completed",
      operations: q.operations.map((op) => snapshot(op, "completed")),
    }),
    store,
    {
      enabled: async () => {
        if (++checks === 1) {
          entered.resolve();
          return firstCheck.promise;
        }
        return true;
      },
    },
  );
  tracker.ensure();
  await entered.promise;
  tracker.ensure();
  firstCheck.resolve(false);
  await vi.waitFor(() => expect(store.getDelegation(id)?.status).toBe("completed"));
});

it("相同会话中两条委托按命令取本轮最终正文，跨页、空回合和换代均不串用", async () => {
  const { readCommandReply } = await import("../src/zbot-openzwork/command-reply.js");
  const header = (rowId: number, turnId: string, sourceCommandId: string) => ({
    kind: "turnHeader",
    state: "completedSuccess",
    rowId,
    turnId,
    sourceCommandId,
  });
  const text = (rowId: number, turnId: string, value: string) => ({
    kind: "assistantText",
    state: "complete",
    rowId,
    turnId,
    text: value,
  });
  const first = "FIRST final" + "正文".repeat(2500) + "尚未验收";
  const pages = [
    [header(1, "a", "first"), text(2, "a", "draft"), text(3, "a", first)],
    [header(4, "empty", "empty"), header(5, "b", "second"), text(6, "b", "SECOND final")],
  ];
  let olderEpoch = "e";
  const agent = {
    conversationRowsRangeV4: vi.fn(async (params: { beforeRowId?: number }) => ({
      rows: params.beforeRowId ? pages[0] : pages[1],
      hasMore: !params.beforeRowId,
      atLogEpoch: params.beforeRowId ? olderEpoch : "e",
    })),
  };
  const read = (id: string) =>
    readCommandReply(
      agent as never,
      { sourceServerId: "local", sessionId: "sess_t", workspacePath: root },
      id,
      "e",
      new AbortController().signal,
    );
  expect(await read("first")).toEqual([{ text: "draft" }, { text: first }]);
  expect(await read("second")).toEqual([{ text: "SECOND final" }]);
  expect(await read("empty")).toBeUndefined();
  expect(await read("missing")).toBeUndefined();

  const id = delegate("first");
  const recipient = { sourceServerId: "local", workspacePath: "/assistant", sessionId: "core" };
  store.saveCore({ workspacePath: recipient.workspacePath, projectId: "p", now: 1 });
  store.adoptSession("core", recipient, 1);
  await observe(
    async (_ctx, query) => ({
      status: "completed",
      operations: [snapshot(query.operations[0]!, "completed")],
    }),
    store,
    { readCommandReply: (_target, commandId) => read(commandId), now: () => 1 },
  ).refresh();
  expect(store.getDelegation(id)?.preview).toBe(first.slice(0, 4000));
  expect(store.automatic.claim(60_001)).toMatchObject({
    events: [
      {
        commandId: "first",
        reply: "excerpt",
        detail: expect.stringMatching(/^draft\n\nFIRST final.*尚未验收$/s),
        segmentCount: 2,
        originalLength: first.length + "draft\n\n".length,
      },
    ],
  });

  olderEpoch = "replacement";
  expect(await read("first")).toBeUndefined();
});

it.each([
  [3998, "🙂"],
  [3999, ""],
] as const)("ZB-41 工作台预览在 %i 个普通字符后只保存完整表情", async (length, kept) => {
  const id = delegate("preview");
  const prefix = "文".repeat(length);
  const text = prefix + "🙂仍待验收";
  await observe(
    async (_ctx, query) => ({
      status: "completed",
      operations: [snapshot(query.operations[0]!, "completed")],
    }),
    store,
    { readCommandReply: async () => [{ text: "前段" }, { text }] },
  ).refresh();

  // SQLite 会将半个代理对替换成乱码，必须检查写入后读回的预览。
  expect(store.getDelegation(id)?.preview).toBe(prefix + kept);
});

it.each([
  { name: "普通正文", last: "已提交" },
  { name: "结构化正文", last: "    files:\n      - report.md  \n" },
  ...[599, 600, 601].map((length) => ({
    name: `${length} 码元`,
    last: "    " + "文".repeat(length - "尚未验收\n\n    ".length),
  })),
])("ZB-41 同命令跨页交付保留前段限制，工作台仍展示末段，长文可回查（$name）", async ({ last }) => {
  const { readCommandReply } = await import("../src/zbot-openzwork/command-reply.js");
  const a = delegate("segments");
  const b = delegate("long");
  const recipient = { sourceServerId: "local", workspacePath: "/assistant", sessionId: "core" };
  store.saveCore({ workspacePath: recipient.workspacePath, projectId: "p", now: 1 });
  store.adoptSession("core", recipient, 1);
  const long = "前".repeat(350) + "禁止发布" + "后".repeat(500);
  const row = (rowId: number, turnId: string, text: string, state = "complete") => ({
    kind: "assistantText",
    rowId,
    turnId,
    text,
    state,
    assistantResponseId: `msg_${rowId}`,
  });
  const header = (id: string) => ({
    kind: "turnHeader",
    rowId: 1,
    turnId: id,
    state: "completedSuccess",
    sourceCommandId: id,
  });
  const agent = {
    conversationRowsRangeV4: async ({
      beforeRowId,
      sessionId,
    }: {
      beforeRowId?: number;
      sessionId: string;
    }) => {
      const single = sessionId === "sess_long";
      return {
        atLogEpoch: "e",
        hasMore: !single && !beforeRowId,
        rows: single
          ? [header("long"), row(2, "long", long)]
          : beforeRowId
            ? [
                header("segments"),
                row(2, "segments", "尚未验收"),
                row(3, "segments", "未完成", "streaming"),
              ]
            : [row(4, "segments", " \t\n"), row(5, "segments", last), row(6, "other", "别的回合")],
      };
    },
  };
  await observe(
    async (_ctx, query) => ({
      status: "completed",
      operations: query.operations.map((op) => snapshot(op, "completed")),
    }),
    store,
    {
      readCommandReply: (...args) => readCommandReply(agent as never, ...args),
      now: () => 1,
    },
  ).refresh();
  const batch = store.automatic.claim(60_001);
  if (!batch || batch === "skipped") throw new Error("missing report");
  const sendToSession = vi.fn(async (_ctx: unknown, _input: { prompt: string }) => ({
    admission: "accepted",
    operation: { commandId: "report" },
  }));
  const send = bindZbotReportSender(
    { service: { control: { sendToSession } } } as never,
    {} as never,
  );
  await send(batch, recipient, async () => store.automatic.beginSubmission(batch, 60_001));
  const prompt = sendToSession.mock.calls[0]![1].prompt;
  expect(prompt).toContain("ReadSession");
  const events = JSON.parse(prompt.split("\n").at(-1)!);
  expect(events).toMatchObject([
    { commandId: "segments", sessionId: "sess_segments" },
    {
      commandId: "long",
      sessionId: "sess_long",
      reply: "excerpt",
      segmentCount: 1,
      firstMessageId: "msg_2",
      lastMessageId: "msg_2",
      originalLength: long.length,
      detail: expect.stringContaining("中间已省略"),
    },
  ]);
  const full = "尚未验收\n\n" + last;
  if (full.length <= 600) {
    expect(events[0]).toMatchObject({ reply: "full", detail: full });
  } else {
    expect(events[0]).toMatchObject({
      reply: "excerpt",
      originalLength: 601,
      segmentCount: 2,
      firstMessageId: "msg_2",
      lastMessageId: "msg_5",
      detail: expect.stringMatching(/^尚未验收\n\n    文+\n…（中间已省略）…\n文+$/),
    });
    expect(events[0].detail).toHaveLength(600);
  }
  expect(store.getDelegation(a)?.preview).toBe(last);
  expect(store.getDelegation(b)?.preview).toBe(long);
});

it("OW-P130：长等待期间排队命令被撤回时立即刷新命令账本返回 failed/inputCancelled", async () => {
  const { observeAppOperation } = await import("../src/app-control/observation.js");
  let emitFrame: ((wire: unknown) => void) | undefined;
  const makeSnapshot = (seq: number, queued: boolean) => ({
    protocolVersion: 1,
    sessionId: "sess_wait",
    logEpoch: "epoch-1",
    seq,
    revision: seq,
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
    queue: {
      items: queued
        ? [
            {
              queueItemId: "q-1",
              sourceCommandId: "cmd-cancel",
              clientId: "assistant",
              kind: "sendText",
              text: "hello",
              attachments: [],
              delivery: { requested: "queue", admitted: "queue" },
              order: { admissionSeq: 1, queuePosition: 0 },
              steer: { state: "notRequested" },
              dispatch: { state: "queued" },
              admittedAt: 1,
            },
          ]
        : [],
      autoDrain: true,
    },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
  });
  let queryCount = 0;
  const agent = {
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
          topic: "conversation/sess_wait",
          subscriptionId: "sub-1",
          frame: {
            topic: "conversation/sess_wait",
            subscriptionId: "sub-1",
            fromSeq: 0,
            toSeq: 1,
            sentAt: 1,
            payload: { kind: "snapshot", snapshot: makeSnapshot(1, true) },
          },
        }),
      );
      return { ack: { subscriptionId: "sub-1", logEpoch: "epoch-1" } };
    }),
    unsubscribeConversationV4: vi.fn(async () => {}),
    queryConversationCommandsV4: vi.fn(async () => {
      queryCount += 1;
      return {
        results: [
          {
            key: { sessionId: "sess_wait", commandId: "cmd-cancel" },
            result:
              queryCount === 1
                ? {
                    commandId: "cmd-cancel",
                    status: "accepted",
                    result: { type: "inputAccepted", delivery: "queue", inputId: "cmd-cancel" },
                  }
                : {
                    commandId: "cmd-cancel",
                    status: "failed",
                    reasonCode: "fault.command.inputCancelled",
                  },
          },
        ],
      };
    }),
  };
  const controller = new AbortController();
  const feed = await observeAppOperation(
    agent as never,
    {
      commandId: "cmd-cancel",
      sessionId: "sess_wait",
      session: {
        kind: "app",
        sourceServerId: "local",
        workspacePath: "/work",
        sessionId: "sess_wait",
      },
    },
    controller.signal,
    "conn-1",
  );
  try {
    expect(feed.initial.status).toBe("queued");
    const iterator = feed.updates[Symbol.asyncIterator]();
    const nextUpdate = iterator.next();
    emitFrame?.({
      wireVersion: 1,
      kind: "complete",
      deliveryKind: "online",
      logicalFrameId: "frame-2",
      logicalFrameOrdinal: 2,
      topic: "conversation/sess_wait",
      subscriptionId: "sub-1",
      frame: {
        topic: "conversation/sess_wait",
        subscriptionId: "sub-1",
        fromSeq: 1,
        toSeq: 2,
        sentAt: 2,
        payload: {
          kind: "deltas",
          deltas: [{ op: "state.updated", patch: { queue: { items: [], autoDrain: true } } }],
        },
      },
    });
    const result = await nextUpdate;
    expect(result.done).toBe(false);
    expect(result.value).toMatchObject({
      type: "snapshot",
      snapshot: {
        status: "failed",
        reason: "fault.command.inputCancelled",
      },
    });
    expect(queryCount).toBe(2);
  } finally {
    controller.abort();
    await feed.close();
  }
});

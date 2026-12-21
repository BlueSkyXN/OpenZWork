// OW-P078：只让当前恢复帧的失败终止强制快照。在线坏帧不能清空已有会话。
import { expect, it, vi } from "vitest";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import { SessionsIndexStore } from "@/v4/sessionsIndexStore.js";

const subscriptionId = "sub-test";
const ack = { subscriptionId, mode: "snapshot", logEpoch: "e" };
const topic = "conversation/session";
function transport() {
  let notify!: (value: unknown) => void;
  const deferred = Promise.withResolvers<{ ack: typeof ack }>();
  return {
    onFrame: () => () => {},
    onRuntimeRestart: () => () => {},
    onAssemblyFault(callback: typeof notify) {
      notify = callback;
      return () => {};
    },
    subscribe: vi.fn(async (_params: { base?: unknown }) => ({ ack })),
    activate: () => {},
    unsubscribe: vi.fn(async () => {}),
    resync: vi.fn(() => deferred.promise),
    fault(
      deliveryKind: "online" | "recovery" | "initial",
      reasonCode = "proto.frameAssemblyInvalidPayload",
      id = subscriptionId,
    ) {
      notify({
        topic,
        subscriptionId: id,
        deliveryKind,
        reasonCode,
      });
    },
    recovered: () => deferred.resolve({ ack }),
  };
}

it("OW-P078：列表等待恢复时保留旧内容并允许新快照接续", async () => {
  const t = transport(),
    store = new SessionsIndexStore();
  try {
    await store.connect(t as never);
    const frame = (id: string, toSeq: number) => ({
      subscriptionId,
      toSeq,
      payload: {
        kind: "snapshot",
        snapshot: { workspaceId: "w", logEpoch: "e", sessions: [{ sessionId: id }] },
      },
    });
    store.handleFrame(frame("first", 1) as never, { deliveryKind: "initial" });
    t.fault("online");
    t.fault("online");
    expect(t.resync).toHaveBeenCalledTimes(1);
    expect(t.resync).toHaveBeenCalledWith(expect.objectContaining({ forceSnapshot: true }));
    expect(store.getStatus()).toBe("live");
    expect(store.getState().sessions.has("first")).toBe(true);
    store.handleFrame(frame("next", 2) as never, { deliveryKind: "recovery" });
    t.recovered();
    await Promise.resolve();
    expect(store.getState().sessions.has("next")).toBe(true);
    expect(t.unsubscribe).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});

it.each(["index", "conversation"])("OW-P078：%s 只有恢复自身失败才终止", async (which) => {
  const t = transport();
  const store =
    which === "index"
      ? new SessionsIndexStore()
      : new ConversationProjectionStore(topic, t as never);
  try {
    if (store instanceof SessionsIndexStore) await store.connect(t as never);
    else await store.connect();
    const status = () =>
      store instanceof SessionsIndexStore ? store.getStatus() : store.getState().status;
    expect(status()).toBe("live");
    t.fault("online");
    t.fault("online");
    expect(status()).toBe("live");
    expect(t.resync).toHaveBeenCalledTimes(1);
    t.fault("recovery");
    expect(status()).toBe("error");
  } finally {
    await store.close();
  }
});

it.each([true, false])(
  "OW-P078 普通恢复遇在线内容错误仍接纳快照（ACK 先到 %s）",
  async (ackFirst) => {
    const t = transport(),
      store = new SessionsIndexStore();
    const frame = (sessionId: string, toSeq: number) => ({
      subscriptionId,
      toSeq,
      payload: {
        kind: "snapshot",
        snapshot: { workspaceId: "w", logEpoch: "e", sessions: [{ sessionId }] },
      },
    });
    try {
      await store.connect(t as never);
      store.handleFrame(frame("before", 1) as never, { deliveryKind: "initial" });
      t.fault("online", "proto.frameAssemblyTimeout");
      if (ackFirst) {
        t.recovered();
        await Promise.resolve();
      }
      t.fault("online");
      store.handleFrame(frame("after", 2) as never, { deliveryKind: "recovery" });
      if (!ackFirst) {
        t.recovered();
        await Promise.resolve();
      }
      expect(store.getStatus()).toBe("live");
      expect(store.getState().sessions.has("after")).toBe(true);
      expect(t.unsubscribe).not.toHaveBeenCalled();
      expect(t.resync).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  },
);

it("OW-P078 恢复帧之后的在线内容错误需要新快照，不能按普通断档续传", async () => {
  const t = transport(),
    store = new SessionsIndexStore();
  try {
    await store.connect(t as never);
    t.fault("online");
    store.handleFrame(
      {
        subscriptionId,
        toSeq: 2,
        payload: { kind: "snapshot", snapshot: { workspaceId: "w", logEpoch: "e", sessions: [] } },
      } as never,
      { deliveryKind: "recovery" },
    );
    t.fault("online");
    t.recovered();
    await Promise.resolve();
    expect(t.resync).toHaveBeenCalledTimes(2);
    expect(t.resync).toHaveBeenLastCalledWith(expect.objectContaining({ forceSnapshot: true }));
  } finally {
    store.close();
  }
});

// OW-P078：resync 沿用订阅 ID。收到 resume 确认就切到强制快照，会把随后到达的
// 增量错误误认为新快照失败。窗口投影与会话列表必须遵守相同的交接顺序。
for (const kind of ["index", "conversation"]) {
  const snapshot = (seq: number) => ({
    subscriptionId,
    topic,
    fromSeq: 0,
    toSeq: seq,
    payload: {
      kind: "snapshot",
      snapshot: {
        logEpoch: "e",
        seq,
        workspaceId: "w",
        sessions: [{ sessionId: "visible" }],
        sessionId: "session",
        rows: { window: [], totalCount: 0, firstRowId: null },
        queue: { items: [] },
        pendingCommands: [],
        modelTransition: null,
      },
    },
  });

  it.each(["ACK 先到", "坏帧先到", "有效增量", "增量超时", "新快照损坏", "新快照超时"] as const)(
    `OW-P078 ${kind} 等待 resume 结束后仅请求一次强制快照（%s）`,
    async (order) => {
      const t = transport();
      const resume = Promise.withResolvers<{ ack: typeof ack }>();
      t.resync.mockImplementationOnce(() => resume.promise);
      const store =
        kind === "index"
          ? new SessionsIndexStore()
          : new ConversationProjectionStore(topic, t as never);
      const watermark = () =>
        store instanceof SessionsIndexStore ? store.getState().seq : store.getState().snapshot?.seq;
      const timeout = order === "增量超时" || order === "新快照损坏" || order === "新快照超时";
      if (timeout) vi.useFakeTimers();
      try {
        if (store instanceof SessionsIndexStore) await store.connect(t as never);
        else await store.connect();
        store.handleFrame(snapshot(1) as never, { deliveryKind: "initial" });
        t.fault("online", "proto.frameAssemblyTimeout");
        t.fault("online");
        if (order === "坏帧先到") t.fault("recovery");
        resume.resolve({ ack: { ...ack, mode: "resume" } });
        await Promise.resolve();
        if (order !== "坏帧先到") expect(t.resync).toHaveBeenCalledTimes(1);
        if (order === "ACK 先到") t.fault("recovery");
        if (order === "有效增量") {
          store.handleFrame(
            {
              subscriptionId,
              topic,
              fromSeq: 1,
              toSeq: 1,
              payload: { kind: "deltas", deltas: [] },
            } as never,
            { deliveryKind: "recovery" },
          );
        }
        if (timeout) {
          // OW-P078：旧增量在超时后才到达。新订阅确认前后都不允许旧帧或旧错误终止恢复。
          const next = Promise.withResolvers<{ ack: typeof ack }>();
          t.subscribe.mockImplementationOnce(() => next.promise);
          await vi.advanceTimersByTimeAsync(PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
          expect(t.subscribe).toHaveBeenCalledTimes(2);
          expect(t.subscribe.mock.calls.at(-1)?.[0].base).toBeUndefined();
          expect(t.unsubscribe).toHaveBeenCalledWith(subscriptionId);
          t.fault("recovery");
          expect(watermark()).toBe(1);
          next.resolve({ ack: { ...ack, subscriptionId: "new" } });
          await vi.advanceTimersByTimeAsync(0);
          t.fault("recovery");
          store.handleFrame(snapshot(3) as never, { deliveryKind: "recovery" });
          expect(watermark()).toBe(1);
          const status = () =>
            store instanceof SessionsIndexStore ? store.getStatus() : store.getState().status;
          if (order === "增量超时") {
            store.handleFrame({ ...snapshot(5), subscriptionId: "new" } as never, {
              deliveryKind: "initial",
            });
            await vi.advanceTimersByTimeAsync(PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
            expect(watermark()).toBe(5);
            expect(status()).toBe("live");
          } else {
            if (order === "新快照损坏")
              t.fault("initial", "proto.frameAssemblyInvalidPayload", "new");
            else
              await vi.advanceTimersByTimeAsync(PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
            expect(status()).toBe("error");
          }
          expect(t.resync).toHaveBeenCalledTimes(1);
          return;
        }
        expect(watermark()).toBe(1);
        expect(t.resync).toHaveBeenCalledTimes(2);
        expect(t.resync).toHaveBeenLastCalledWith(expect.objectContaining({ forceSnapshot: true }));
        t.recovered();
        await Promise.resolve();
        store.handleFrame(snapshot(5) as never, { deliveryKind: "recovery" });
        expect(watermark()).toBe(5);
        expect(t.unsubscribe).not.toHaveBeenCalled();
        expect(t.resync).toHaveBeenCalledTimes(2);
      } finally {
        await store.close();
        if (timeout) vi.useRealTimers();
      }
    },
  );

  // OW-P078：重试取得 ACK 后仍是最后一次强制快照。暂存溢出和瞬态错误不能互相重置额度。
  const overflow = new Error("fault.subscription.initialFrameStagingOverflow");
  const transient = new Error(
    kind === "index" ? "EBUSY: config.json.lock" : "ZCode agent transport closed",
  );
  it.each([
    ["暂存溢出", [overflow]],
    ["瞬态错误", [transient]],
    ["交替失败", [overflow, transient, overflow]],
  ] as const)(`OW-P078 ${kind} 订阅重试保留恢复边界（%s）`, async (_, failures) => {
    vi.useFakeTimers();
    try {
      const exhausted = failures.length > 1;
      for (const outcome of exhausted ? ["停止"] : ["超时", "损坏", "成功"]) {
        const t = transport();
        const store =
          kind === "index"
            ? new SessionsIndexStore()
            : new ConversationProjectionStore(topic, t as never);
        const status = () =>
          store instanceof SessionsIndexStore ? store.getStatus() : store.getState().status;
        const seq = () =>
          store instanceof SessionsIndexStore
            ? store.getState().seq
            : store.getState().snapshot?.seq;
        const deadline = PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs;
        try {
          if (store instanceof SessionsIndexStore) await store.connect(t as never);
          else await store.connect();
          store.handleFrame(snapshot(1) as never, { deliveryKind: "initial" });
          t.resync.mockResolvedValueOnce({ ack: { ...ack, mode: "resume" } });
          for (const error of failures) t.subscribe.mockRejectedValueOnce(error);
          t.subscribe.mockResolvedValueOnce({ ack: { ...ack, subscriptionId: "fresh" } });
          t.fault("online", "proto.frameAssemblyTimeout");
          await vi.advanceTimersByTimeAsync(deadline + (failures.includes(transient) ? 250 : 0));
          expect(t.subscribe).toHaveBeenCalledTimes(exhausted ? 4 : 3);
          for (const [params] of t.subscribe.mock.calls.slice(1))
            expect(params.base).toBeUndefined();
          if (!exhausted) {
            expect(seq()).toBe(1);
            if (outcome === "损坏")
              t.fault("initial", "proto.frameAssemblyInvalidPayload", "fresh");
            else {
              if (outcome === "成功")
                store.handleFrame({ ...snapshot(5), subscriptionId: "fresh" } as never, {
                  deliveryKind: "initial",
                });
              await vi.advanceTimersByTimeAsync(deadline);
            }
          }
          expect(status()).toBe(outcome === "成功" ? "live" : "error");
          if (outcome === "成功") expect(seq()).toBe(5);
          expect(t.resync).toHaveBeenCalledTimes(1);
        } finally {
          await store.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
}

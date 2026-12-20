// OW-P078：只让当前恢复帧的失败终止强制快照。在线坏帧不能清空已有会话。
import { expect, it, vi } from "vitest";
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
    subscribe: async () => ({ ack }),
    activate: () => {},
    unsubscribe: vi.fn(async () => {}),
    resync: vi.fn(() => deferred.promise),
    fault(deliveryKind: "online" | "recovery", reasonCode = "proto.frameAssemblyInvalidPayload") {
      notify({
        topic,
        subscriptionId,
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

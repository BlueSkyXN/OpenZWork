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
    fault(deliveryKind: "online" | "recovery") {
      notify({
        topic,
        subscriptionId,
        deliveryKind,
        reasonCode: "proto.frameAssemblyInvalidPayload",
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

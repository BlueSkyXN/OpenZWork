import { expect, it } from "vitest";
import type { SessionEvent } from "@zcode/contracts";
import { createEventObserver, type Observation } from "../../src/otel-export/events.js";

type MakeEvent = (type: SessionEvent["type"], payload?: unknown, turn?: string) => SessionEvent;
const CAPACITY = 1024;

function harness(event: MakeEvent) {
  // 只比较选择对象的身份，避免文件读取与并发调度影响配置切换的时序。
  const previous = Promise.resolve(undefined);
  const current = Promise.resolve(undefined);
  let selection = previous;
  let selections = 0;
  const facts: Array<Observation & { target: string }> = [];
  const observe = createEventObserver(
    () => {
      selections++;
      return selection;
    },
    (bound, fact) => facts.push({ ...fact, target: bound === previous ? "previous" : "current" }),
  );
  function model(id: number, state: string, turn?: string) {
    const e = event(
      "model_network_status",
      {
        requestId: String(id),
        attempt: 1,
        type: "model_request_" + state,
        ...(state === "failed" ? { reason: "cancelled" } : {}),
      },
      turn,
    );
    observe(turn === undefined ? { ...e, turnId: undefined } : e);
  }
  return {
    model,
    observe,
    facts,
    switchTarget: () => {
      selection = current;
    },
    selections: () => selections,
  };
}

export function checkOtelActivityCapacity(event: MakeEvent) {
  it("OT-04/05 活动满载保留旧绑定，拒绝的请求不能在空位释放后转投", () => {
    const h = harness(event);
    h.model(0, "queued");
    for (let i = 1; i < CAPACITY + 2; i++) h.model(i, "started");
    h.model(CAPACITY + 2, "queued");
    h.switchTarget();
    h.model(0, "failed");
    h.model(1, "completed");
    h.model(CAPACITY, "completed");
    h.model(CAPACITY + 2, "admitted");
    h.model(CAPACITY + 2, "started");
    h.model(CAPACITY + 2, "completed");
    h.model(CAPACITY + 3, "started");
    h.model(CAPACITY + 3, "completed");
    h.model(CAPACITY + 4, "completed");
    h.observe({
      ...event("tool_call_error", { toolCallId: "standalone", error: { type: "tool_not_found" } }),
      turnId: undefined,
    });
    expect(h.facts.map((f) => [f.target, f.outcome])).toEqual([
      ["previous", "completed"],
      ["current", "completed"],
      ["current", "completed"],
      ["current", "error"],
    ]);
    expect(h.selections()).toBe(CAPACITY + 3);
  });

  it("OT-05 轮次满载时保留长轮次，去重窗口滚动后重复开始不能重绑", () => {
    const h = harness(event);
    const first = event("turn_started", {}, "0");
    h.observe(first);
    for (let i = 1; i <= CAPACITY; i++) h.observe(event("turn_started", {}, String(i)));
    const refused = String(CAPACITY);
    h.switchTarget();
    h.observe(event("turn_complete", {}, "1"));
    h.observe(first);
    h.model(1, "completed", "0");
    h.model(2, "started", refused);
    h.observe(event("turn_complete", {}, refused));
    h.model(2, "completed", refused);
    h.observe(event("turn_complete", {}, "0"));
    h.observe(event("turn_started", {}, "new"));
    h.model(3, "completed", "new");
    h.observe(event("turn_complete", {}, "new"));
    expect(h.facts.map((f) => [f.target, f.name])).toEqual([
      ["previous", "invoke_agent"],
      ["previous", "chat"],
      ["previous", "invoke_agent"],
      ["current", "chat"],
      ["current", "invoke_agent"],
    ]);
    expect(h.facts[1]?.parentSpanId).toBe(h.facts[2]?.spanId);
    expect(h.selections()).toBe(CAPACITY + 1);
  });

  it("OT-05 拒绝标识也满时不猜测迟到事件的接收端，后续新轮次仍能计量", () => {
    const h = harness(event);
    h.observe(event("turn_started", {}, "old"));
    for (let i = 0; i <= CAPACITY * 2; i++) h.model(i, "queued");
    h.model(1, "queued", "old");
    h.switchTarget();
    h.model(0, "failed");
    h.model(CAPACITY, "failed");
    h.model(1, "started", "old");
    h.model(1, "failed", "old");
    h.observe(event("turn_complete", {}, "old"));
    h.model(CAPACITY * 2, "admitted");
    h.model(CAPACITY * 2, "started");
    h.model(CAPACITY * 2, "completed");
    h.model(1, "started");
    h.model(1, "completed");
    h.observe(event("turn_started", {}, "fresh"));
    h.model(2, "started", "fresh");
    h.model(2, "completed", "fresh");
    h.observe(event("turn_complete", {}, "fresh"));
    expect(h.facts.map((f) => [f.target, f.name])).toEqual([
      ["previous", "invoke_agent"],
      ["previous", "chat"],
      ["current", "chat"],
      ["current", "invoke_agent"],
    ]);
    expect(h.selections()).toBe(CAPACITY + 2);
  });
}

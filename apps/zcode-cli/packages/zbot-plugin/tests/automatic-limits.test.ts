import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { ZbotRunBudget } from "../../../../../packages/services/src/extensions/zbot-budget-openzwork.js";
import { reserveZbotSchedule } from "../../../../../packages/services/src/extensions/zbot-schedule-openzwork.js";
import { ZCodeV4CommandRejectedError } from "../../../../../packages/services/src/zcode-agent/zcodeV4HostCommand.js";

it("短周期按 15 分钟创建，指定工作时段保持在原日历内，长周期照常", async () => {
  const { normalizeZbotSchedule: normalize } =
    await import("../../../../../packages/services/src/extensions/zbot-cadence-openzwork.js");
  expect(
    normalize(
      {
        relativeDelayMinutes: 3,
        workspacePath: "sample",
        title: "提醒",
        prompt: "提醒",
        cronExpr: "* * * * *",
        recurring: false,
      },
      15,
    ),
  ).toMatchObject({ relativeDelayMinutes: 15, recurring: false });
  expect(
    normalize({ intervalUnit: "minute", interval: 5, cronExpr: "* * * * *" }, 15),
  ).toMatchObject({ interval: 15, intervalUnit: "minute" });
  expect(normalize({ cronExpr: "* * * * *" }, 15)).toMatchObject({
    scheduleRule: { interval: 15, unit: "minute" },
  });
  expect(normalize({ cronExpr: "*/5 9-17 * * 1-5" }, 15).cronExpr).toBe(
    "0,15,30,45 9,10,11,12,13,14,15,16,17 * * 1-5",
  );
  expect(normalize({ cronExpr: "30 16 * * 5" }, 15)).toEqual({ cronExpr: "30 16 * * 5" });
});

it("计划间隔按预定时间核对，提前失败和拒绝退回额度，失联及其重试保留额度", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zbot-schedule-admission-"));
  try {
    const file = join(dir, "budget.sqlite");
    const t = new Date();
    t.setHours(9, 0, 0, 0);
    let actual = t.getTime() + 5000;
    const budget = new ZbotRunBudget(file, () => new Date(actual));
    await budget.reserve("schedule/plan:" + t.getTime(), "schedule", "09:00", "plan", t.getTime());
    actual = t.getTime() + 15 * 60000 + 1000;
    expect(
      await budget.reserve(
        "schedule/plan:second",
        "schedule",
        "09:15",
        "plan",
        t.getTime() + 15 * 60000,
      ),
    ).toBe("reserved");
    const guard = (id: string) =>
      reserveZbotSchedule(file, { runId: id, planId: id, title: "测试", scheduledAt: Date.now() });
    const current = new ZbotRunBudget(file);
    const count = (await current.snapshot()).count;
    const cancelled = await guard("prepare");
    await cancelled.cancelBeforeSubmission();
    expect((await current.snapshot()).count).toBe(count);
    const refused = await guard("rejected");
    await expect(
      refused.submit(async () => {
        throw new ZCodeV4CommandRejectedError(
          "sendText",
          { status: "rejected", reasonCode: "modelUnavailable" } as never,
          "fixture",
        );
      }),
    ).rejects.toThrow("rejected");
    expect((await current.snapshot()).count).toBe(count);
    const unknown = await guard("unknown");
    await expect(
      unknown.submit(async () => {
        throw new Error("lost ACK");
      }),
    ).rejects.toThrow("lost ACK");
    await (await guard("unknown")).cancelBeforeSubmission();
    expect((await current.snapshot()).count).toBe(count + 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("超出限额的自动汇报只更新面板，原批次停止重试", async () => {
  const { OperationTracker } = await import("../src/tracker.js");
  const { newState } = await import("../src/contract.js");
  const state = newState();
  state.brainId = "sess_zbot";
  state.events.push({
    key: "example",
    sessionId: "sess_task",
    commandId: "cmd_done",
    status: "completed",
    sequence: 1,
  });
  let attempted = 0;
  const tracker = new OperationTracker(
    {
      sessions: {
        sendToSession: async () => {
          attempted++;
          throw Object.assign(new Error("今日自动运行已达上限。"), { code: "zbot-daily-limit" });
        },
      },
    } as never,
    state,
    {
      save: async () => {},
      changed() {},
      enabled: () => true,
      autoReport: () => true,
      model: () => "",
      notify: async () => {},
      error(e) {
        throw e;
      },
    },
  );
  try {
    await tracker.flushReport();
    await tracker.flushReport();
    expect(attempted).toBe(1);
    expect(state.events).toHaveLength(0);
    expect(state.reports).toHaveLength(0);
  } finally {
    tracker.dispose();
  }
});

it("核心定时和小 bot 转交共两轮，汇报另计；并发、重开、跨日和明确拒绝分别结算", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "zbot-budget-"));
  let now = new Date(2026, 2, 20, 23, 59);
  const open = () => new ZbotRunBudget(join(tmp, "budget.sqlite"), () => new Date(now));
  try {
    const a = open(),
      b = open();
    expect(await a.snapshot()).toMatchObject({ daily: 50, minutes: 15, count: 0 });
    await a.update({ daily: 2, minutes: 15 });
    expect(
      await Promise.all([
        a.reserve("cron/1", "schedule", "核心"),
        b.reserve("cron/1", "schedule", "核心"),
      ]),
    ).toEqual(["reserved", "reserved"]);
    expect(await b.reserve("handoff/1", "handoff", "资料助手")).toBe("reserved");
    expect(await a.reserve("report/1", "report", "委托进展")).toBe("limit");
    expect(await open().snapshot()).toMatchObject({
      count: 2,
      skipped: [{ kind: "report", label: "委托进展" }],
    });
    now = new Date(2026, 2, 21, 0, 0);
    expect(await a.snapshot()).toMatchObject({ count: 0, skipped: [] });
    expect(await a.reserve("handoff/1", "handoff", "资料助手")).toBe("reserved");
    expect((await a.snapshot()).count).toBe(0);
    const claims = await Promise.all([
      a.reserve("2", "schedule", "A"),
      b.reserve("3", "report", "B"),
      a.reserve("4", "handoff", "C"),
    ]);
    expect(claims.filter((result) => result === "reserved")).toHaveLength(2);
    const accepted = claims.indexOf("reserved");
    await b.release(String(accepted + 2));
    expect((await a.snapshot()).count).toBe(1);
    expect(await b.reserve("new", "report", "委托进展")).toBe("reserved");
    now = new Date(2026, 2, 22, 9, 0);
    expect(await a.reserve("cron/second", "schedule", "每日报表", "plan")).toBe("reserved");
    now.setMinutes(10);
    expect(await b.reserve("cron/too-soon", "schedule", "每日报表", "plan")).toBe("interval");
    now.setMinutes(15);
    expect(await b.reserve("cron/third", "schedule", "每日报表", "plan")).toBe("reserved");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

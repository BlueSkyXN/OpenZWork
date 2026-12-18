// OW-P073：已派发记录可由用户删除，迟到的运行终态只能释放原锁，不能重新入队。
import { expect, it, vi } from "vitest";
import { AutomationRepo } from "@zcode/services/node";
import { settleCronRunTerminalOutcome } from "../src/host/cronRunLifecycle.js";

it.each(["schedule", "manual"] as const)(
  "OW-P073 删除后 %s 终态不会重建 claimed 历史",
  async (trigger) => {
    const repo = new AutomationRepo(":memory:");
    try {
      const now = Date.now();
      const { automationId, workspaceKey } = await repo.create(
        {
          workspacePath: "/sample",
          title: "test",
          prompt: "test",
          cronExpr: "0 * * * *",
          recurring: true,
        },
        { nextRunAt: now },
      );
      const runId =
        trigger === "manual"
          ? (await repo.runNow(automationId, { now }))!.run.runId
          : (await repo.claimDue(now))[0].scheduledRunId;
      if (trigger === "schedule") {
        await repo.upsertRunClaimed({
          trigger,
          runId,
          automationId,
          workspaceKey,
          scheduledAt: now,
        });
        await repo.settleScheduledRun(runId, { ok: true, sessionId: "s", at: now + 1 });
      } else await repo.markManualRunDispatched({ runId, sessionId: "s", dispatchedAt: now + 1 });
      await repo.deleteRun(runId, workspaceKey);
      const logWarn = vi.fn();
      await settleCronRunTerminalOutcome({
        trigger,
        automationId,
        runId,
        workspaceKey,
        repo,
        scheduledAt: now,
        taskId: "s",
        outcome: "succeeded",
        logWarn,
      });
      expect(logWarn).not.toHaveBeenCalled();
      expect(await repo.getRun(runId)).toBeNull();
      expect(await repo.claimManualRuns(now + 2)).toEqual([]);
      expect(await repo.runNow(automationId, { now: now + 3 })).not.toBeNull();
    } finally {
      repo.close();
    }
  },
);

it.each(["schedule", "manual"] as const)(
  "OW-P080 %s 实际结束早于派发回执，真实结果、会话与计数可独立恢复",
  async (trigger) => {
    const repo = new AutomationRepo(":memory:");
    const now = Date.now();
    const logWarn = vi.fn();
    try {
      for (const outcome of ["succeeded", "failed", "stopped"] as const) {
        const { automationId, workspaceKey } = await repo.create(
          {
            workspacePath: "/sample",
            title: outcome,
            prompt: "test",
            cronExpr: "0 * * * *",
            recurring: false,
            maxRuns: 1,
          },
          { nextRunAt: trigger === "schedule" ? now : now + 3600000 },
        );
        const runId =
          trigger === "manual"
            ? (await repo.runNow(automationId, { now }))!.run.runId
            : (await repo.claimDue(now))[0]!.scheduledRunId;
        if (trigger === "schedule")
          await repo.upsertRunClaimed({
            trigger,
            runId,
            automationId,
            workspaceKey,
            scheduledAt: now,
          });
        await repo.markRunOutcome(runId, "running");
        const terminal = {
          repo,
          logWarn,
          trigger,
          runId,
          automationId,
          workspaceKey,
          scheduledAt: now,
          taskId: "accepted-task",
          outcome,
          ...(outcome === "failed" ? { error: "执行失败" } : {}),
        };
        await settleCronRunTerminalOutcome(terminal);
        expect(await repo.getRun(runId)).toMatchObject({
          dispatchStatus: "dispatched",
          sessionId: "accepted-task",
          outcome,
        });
        expect((await repo.getRun(runId))?.error).toBe(terminal.error);
        expect((await repo.get(automationId))?.runCount).toBe(1);
        expect(await repo.getScheduledRunCount(automationId)).toBe(trigger === "manual" ? 0 : 1);
        if (trigger === "schedule")
          await repo.settleScheduledRun(runId, {
            ok: true,
            sessionId: "accepted-task",
            at: now + 1,
          });
        else
          await repo.markManualRunDispatched({
            runId,
            sessionId: "accepted-task",
            dispatchedAt: now + 1,
          });
        await settleCronRunTerminalOutcome(terminal);
        await repo.markRunOutcome(runId, "running");
        await repo.markRunOutcome(runId, "failed", "迟到的提交失败");
        expect(await repo.getRun(runId)).toMatchObject({ dispatchStatus: "dispatched", outcome });
        expect((await repo.getRun(runId))?.error).toBe(terminal.error);
        expect((await repo.get(automationId))?.runCount).toBe(1);
        expect(await repo.runNow(automationId, { now: now + 2 })).not.toBeNull();
      }
      expect(logWarn).not.toHaveBeenCalled();
    } finally {
      repo.close();
    }
  },
);

it("OW-P073 回执遇到写库失败后按原时刻结算，不重复派发", async () => {
  const repo = new AutomationRepo(":memory:");
  const { EventEmitter } = await import("node:events");
  const port = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
  const descriptor = Object.getOwnPropertyDescriptor(process, "parentPort");
  Object.defineProperty(process, "parentPort", { configurable: true, value: port });
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 6, 12));
  try {
    const at = Date.now();
    const { automationId } = await repo.create(
      {
        workspacePath: "/sample",
        title: "test",
        prompt: "test",
        cronExpr: "0 * * * *",
        recurring: true,
      },
      { nextRunAt: at },
    );
    const settle = vi
      .spyOn(repo, "settleScheduledRun")
      .mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    vi.doMock("@zcode/services/node", async (original) => ({
      ...(await original<typeof import("@zcode/services/node")>()),
      AutomationRepo: class {
        constructor() {
          return repo;
        }
      },
    }));
    await import("../src/scheduler/index.js");
    await vi.advanceTimersByTimeAsync(0);
    const requests = () =>
      port.postMessage.mock.calls
        .map(([msg]) => msg)
        .filter((msg) => msg.type === "cron-dispatch-request");
    expect(requests()).toHaveLength(1);
    const { runId } = requests()[0];
    port.emit("message", {
      data: { type: "cron-dispatch-result", runId, ok: true, sessionId: "accepted" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settle).toHaveBeenCalledTimes(1);
    expect((await repo.getRun(runId))?.dispatchStatus).toBe("claimed");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(await repo.getRun(runId)).toMatchObject({
      dispatchStatus: "dispatched",
      sessionId: "accepted",
    });
    expect(await repo.get(automationId)).toMatchObject({ lastRunAt: at, runCount: 1 });
    expect(requests()).toHaveLength(1);

    // OW-P080：同轮先认领两条，第一条写历史失败时，第二条不能跟着卡在未派发的锁里。
    const due = Date.now();
    const makePlan = (title: string) =>
      repo.create(
        { workspacePath: "/sample", title, prompt: "test", cronExpr: "0 * * * *", recurring: true },
        { nextRunAt: due },
      );
    const plans = [await makePlan("A"), await makePlan("B")];
    const insert = vi
      .spyOn(repo, "upsertRunClaimed")
      .mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await vi.advanceTimersByTimeAsync(20_000);
    const failedId = insert.mock.calls[0]![0].automationId;
    const other = plans.find((p) => p.automationId !== failedId)!;
    expect(
      requests()
        .slice(1)
        .map((msg) => msg.automationId),
    ).toEqual([other.automationId]);
    expect(await repo.runNow(other.automationId, { now: Date.now() })).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(
      requests()
        .slice(1)
        .map((msg) => msg.automationId),
    ).toEqual([other.automationId, failedId]);
  } finally {
    vi.useRealTimers();
    vi.doUnmock("@zcode/services/node");
    if (descriptor) Object.defineProperty(process, "parentPort", descriptor);
    else Reflect.deleteProperty(process, "parentPort");
    repo.close();
  }
});

it("OW-P073 只为退出 Host 上未收到回执的派发报告失败", async () => {
  const { EventEmitter } = await import("node:events");
  const makeProcess = () => Object.assign(new EventEmitter(), { postMessage: vi.fn() });
  const child = makeProcess();
  const first = makeProcess();
  const second = makeProcess();
  const resolveDispatchHost = vi
    .fn()
    .mockReturnValueOnce(first)
    .mockReturnValueOnce(first)
    .mockReturnValue(second);
  vi.doMock("electron", () => ({ utilityProcess: { fork: () => child } }));
  vi.doMock("../src/main/desktopRuntimeEnv.js", () => ({
    buildHostProcessEnv: () => ({}),
    schedulerModulePath: "/sample/scheduler",
  }));
  vi.doMock("../src/main/resourceManagerWindow.js", () => ({
    registerSchedulerProcess: vi.fn(),
    unregisterSchedulerProcess: vi.fn(),
  }));
  try {
    const { spawnCronScheduler } = await import("../src/main/desktopCronScheduler.js");
    const scheduler = spawnCronScheduler({
      hostProcessLocalEnv: {},
      resolveDispatchHost,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    for (const runId of ["accepted", "pending", "other"])
      child.emit("message", { type: "cron-dispatch-request", runId });
    scheduler.handleCronRunResult({ runId: "accepted", ok: true });
    first.emit("exit", 1);
    expect(child.postMessage.mock.calls.map(([msg]) => msg)).toEqual([
      { type: "cron-dispatch-result", runId: "accepted", ok: true },
      expect.objectContaining({
        type: "cron-dispatch-result",
        runId: "pending",
        ok: false,
        failureKind: "transient",
      }),
    ]);
    child.emit("exit", 0);
    second.emit("exit", 0);
    expect(child.postMessage).toHaveBeenCalledTimes(2);
  } finally {
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/desktopRuntimeEnv.js");
    vi.doUnmock("../src/main/resourceManagerWindow.js");
  }
});

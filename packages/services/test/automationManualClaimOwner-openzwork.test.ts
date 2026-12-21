// OW-P064：手动认领超时后同一计划会被重新认领，旧运行的回执与心跳只能结算它自己的认领。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseAutomationRunId } from "@zcode/shared";
import * as sharedNode from "@zcode/shared/node";
import { AutomationRepo, CLAIM_STALE_MS } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "automation-claim-owner-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function plan(repo: AutomationRepo, nextRunAt: number) {
  return repo.create(
    { workspacePath: root, title: "跟进", prompt: "核对", cronExpr: "0 * * * *", recurring: true },
    { nextRunAt },
  );
}

function claimRow(file: string, automationId: string) {
  const db = new DatabaseSync(file);
  try {
    return db
      .prepare(
        "SELECT running, claimed_at, manual_claim_run_id FROM automations WHERE automation_id=?",
      )
      .get(automationId) as {
      running: number;
      claimed_at: number | null;
      manual_claim_run_id: string | null;
    };
  } finally {
    db.close();
  }
}

async function recordDue(repo: AutomationRepo, at: number) {
  const [a] = await repo.claimDue(at);
  expect(a.nextRunAt).toBe(at);
  const runId = a.scheduledRunId;
  expect(runId).toBe(a.automationId + ":" + at);
  expect(
    await repo.upsertRunClaimed({
      automationId: a.automationId,
      workspaceKey: a.workspaceKey,
      runId,
      scheduledAt: at,
      trigger: "schedule",
    }),
  ).toBe(true);
  return runId;
}

it.each(["暂停", "再次改期"] as const)(
  "OW-P073 新定时运行已认领后%s，旧回执仍只能结算旧运行",
  async (edit) => {
    const file = join(root, "ownership.sqlite");
    const scheduler = new AutomationRepo(file),
      host = new AutomationRepo(file);
    const service = new AutomationService(host);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      for (const result of ["success", "failure", "skip"] as const) {
        const firstAt = Date.now();
        const a = await plan(host, firstAt);
        const old = await recordDue(scheduler, firstAt);
        const updated = await service.update(a.automationId, { cronExpr: "*/11 * * * *" });
        const secondAt = updated!.nextRunAt!;
        expect(secondAt - firstAt).toBeGreaterThan(CLAIM_STALE_MS);
        clock.mockReturnValue(secondAt);
        const current = await recordDue(scheduler, secondAt);
        if (edit === "暂停") await service.setEnabled(a.automationId, false);
        else await service.update(a.automationId, { cronExpr: "*/12 * * * *" });
        expect(await service.runNow(a.automationId)).toBeNull();
        if (result === "success")
          await scheduler.settleScheduledRun(old, { ok: true, sessionId: "old", at: secondAt + 1 });
        else if (result === "failure")
          await scheduler.settleScheduledRun(old, {
            ok: false,
            kind: "transient",
            error: "offline",
            at: secondAt + 1,
          });
        else await scheduler.skipClaimedZbotRun(old, "zbot.schedule.disabled", secondAt + 1);
        expect((await scheduler.getRun(current))?.dispatchStatus).toBe("claimed");
        expect(claimRow(file, a.automationId)).toMatchObject({ running: 1, claimed_at: secondAt });
        expect(await service.runNow(a.automationId)).toBeNull();
        await scheduler.settleScheduledRun(current, {
          ok: true,
          sessionId: "current",
          at: secondAt + 2,
        });
        expect(await service.runNow(a.automationId)).not.toBeNull();
        await host.delete(a.automationId);
      }
    } finally {
      clock.mockRestore();
      scheduler.close();
      host.close();
    }
  },
);

it("OW-P073 重启失败的有限次计划，旧成功仅更新历史，新计划仍能用足次数", async () => {
  const file = join(root, "restart.sqlite");
  const scheduler = new AutomationRepo(file),
    host = new AutomationRepo(file);
  const service = new AutomationService(host);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const firstAt = Date.now();
    const a = await host.create(
      {
        workspacePath: root,
        title: "一次",
        prompt: "运行",
        recurring: false,
        maxRuns: 1,
        cronExpr: "0 * * * *",
      },
      { nextRunAt: firstAt },
    );
    const old = await recordDue(scheduler, firstAt);
    const edited = await service.update(a.automationId, { cronExpr: "*/11 * * * *" });
    const secondAt = edited!.nextRunAt!;
    clock.mockReturnValue(secondAt);
    const failed = await recordDue(scheduler, secondAt);
    await scheduler.settleScheduledRun(failed, {
      ok: false,
      kind: "permanent",
      error: "failed",
      at: secondAt + 1,
    });
    await service.restart(a.automationId);
    const restarted = await host.get(a.automationId);
    expect(restarted!.nextRunAt).toBeGreaterThan(secondAt);
    scheduler.close();
    await scheduler.settleScheduledRun(old, { ok: true, sessionId: "old", at: secondAt + 2 });
    expect(await host.getRun(old)).toMatchObject({
      dispatchStatus: "dispatched",
      sessionId: "old",
    });
    expect(await host.get(a.automationId)).toMatchObject({
      lifecycleStatus: "active",
      enabled: true,
      runCount: 0,
      nextRunAt: restarted!.nextRunAt,
    });
    expect(await host.getScheduledRunCount(a.automationId)).toBe(0);
    clock.mockReturnValue(restarted!.nextRunAt!);
    const [next] = await scheduler.claimDue(Date.now());
    const run = {
      automationId: a.automationId,
      workspaceKey: a.workspaceKey,
      runId: next.scheduledRunId,
      scheduledAt: next.nextRunAt!,
      trigger: "schedule" as const,
    };
    expect(run.runId).not.toBe(failed);
    expect(await scheduler.upsertRunClaimed(run)).toBe(true);
    await scheduler.settleScheduledRun(run.runId, {
      ok: true,
      sessionId: "new",
      at: Date.now() + 1,
    });
    expect(await host.get(a.automationId)).toMatchObject({
      lifecycleStatus: "completed",
      runCount: 1,
    });
  } finally {
    clock.mockRestore();
    scheduler.close();
    host.close();
  }
});

it.each(["回执跳过", "错过触发窗口"] as const)(
  "OW-P073 重启后再次认领相同时刻，原运行的%s与退出释放不改变新认领",
  async (mode) => {
    const file = join(root, "same-slot.sqlite");
    const repo = new AutomationRepo(file);
    try {
      const now = Date.now();
      const a = await plan(repo, now);
      const old = await recordDue(repo, now);
      await repo.restart(a.automationId, { now, nextRunAt: now });
      const [next] = await repo.claimDue(now);
      expect(next.scheduledRunId).not.toBe(old);
      const expected = { automationId: a.automationId, scheduledAt: now, trigger: "schedule" };
      expect(parseAutomationRunId(old)).toEqual(expected);
      expect(parseAutomationRunId(next.scheduledRunId)).toEqual(expected);
      expect(parseAutomationRunId(old + ":restart:0")).toBeNull();
      const slot = {
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        scheduledAt: now,
        trigger: "schedule" as const,
      };
      expect(await repo.upsertRunClaimed({ ...slot, runId: old })).toBe(false);
      expect(await repo.upsertRunClaimed({ ...slot, runId: next.scheduledRunId })).toBe(true);
      if (mode === "回执跳过") await repo.skipClaimedZbotRun(old, "old", now + 1);
      else
        await repo.skipAndReschedule({
          ...slot,
          runId: old,
          reason: "missed",
          nextRunAt: null,
          finalize: true,
        });
      await repo.releaseClaim(a.automationId, old);
      expect(await repo.getRun(old)).toMatchObject({ dispatchStatus: "skipped" });
      expect(await repo.get(a.automationId)).toMatchObject({
        nextRunAt: now,
        dispatchStatus: "claimed",
        lifecycleStatus: "active",
      });
      expect(await repo.runNow(a.automationId, { now: now + 2 })).toBeNull();
      await repo.releaseClaim(a.automationId, next.scheduledRunId);
      expect(await repo.runNow(a.automationId, { now: now + 3 })).not.toBeNull();
    } finally {
      repo.close();
    }
  },
);

it("OW-P073 计划截止时仍在派发的定时运行由自己的回执释放", async () => {
  const file = join(root, "deadline.sqlite");
  const repo = new AutomationRepo(file);
  const now = Date.now();
  try {
    const a = await repo.create(
      {
        workspacePath: root,
        title: "截止",
        prompt: "运行",
        cronExpr: "0 * * * *",
        recurring: true,
        endAt: now + 1,
      },
      { nextRunAt: now },
    );
    const runId = await recordDue(repo, now);
    expect(await repo.claimDue(now + 2)).toEqual([]);
    expect(await repo.get(a.automationId)).toMatchObject({
      lifecycleStatus: "completed",
      enabled: false,
    });
    expect(await repo.runNow(a.automationId, { now: now + 3 })).toBeNull();
    await repo.settleScheduledRun(runId, { ok: true, sessionId: "scheduled", at: now + 4 });
    expect(await repo.get(a.automationId)).toMatchObject({
      lifecycleStatus: "completed",
      runCount: 1,
    });
    expect(await repo.runNow(a.automationId, { now: now + 5 })).not.toBeNull();
  } finally {
    repo.close();
  }
});

it("OW-P073 升级只补回仍能确认的定时持有者，已改期的旧锁由超时回收", async () => {
  const file = join(root, "upgrade.sqlite");
  const repo = new AutomationRepo(file);
  const now = Date.now();
  try {
    const known = await plan(repo, now);
    const knownId = await recordDue(repo, now);
    const edited = await plan(repo, now);
    const editedId = await recordDue(repo, now);
    await repo.update(
      edited.automationId,
      { cronExpr: "*/12 * * * *" },
      { nextRunAt: now + 720_000, resetRetry: true },
    );
    const manual = await plan(repo, now + 3_600_000);
    const held = (await repo.runNow(manual.automationId, { now }))!.run.runId;
    repo.close();

    const db = new DatabaseSync(file);
    try {
      db.exec("ALTER TABLE automations DROP COLUMN last_scheduled_run_id");
      db.exec("ALTER TABLE automations DROP COLUMN schedule_generation");
      db.prepare("DELETE FROM tasks_schema_migration WHERE id=?").run(
        "0009_automation_scheduled_claim",
      );
      await runTasksDatabaseMigrations(db, file);
      expect((await runTasksDatabaseMigrations(db, file)).applied).toHaveLength(0);
      const read = db.prepare(
        "SELECT last_scheduled_run_id, schedule_generation, manual_claim_run_id FROM automations WHERE automation_id=?",
      );
      expect(read.get(known.automationId)).toMatchObject({
        last_scheduled_run_id: knownId,
        schedule_generation: 0,
      });
      expect(read.get(edited.automationId)).toMatchObject({
        last_scheduled_run_id: null,
        schedule_generation: 0,
      });
      expect(read.get(manual.automationId)).toMatchObject({
        last_scheduled_run_id: null,
        manual_claim_run_id: held,
      });
    } finally {
      db.close();
    }
    await repo.settleScheduledRun(knownId, { ok: true, sessionId: "known", at: now + 1 });
    expect(claimRow(file, known.automationId).running).toBe(0);
    await repo.settleScheduledRun(editedId, {
      ok: false,
      kind: "transient",
      error: "old",
      at: now + 2,
    });
    expect(await repo.runNow(edited.automationId, { now: now + 3 })).toBeNull();
    expect(await repo.runNow(edited.automationId, { now: now + CLAIM_STALE_MS })).not.toBeNull();
  } finally {
    repo.close();
  }
});

it("OW-P064 超时重领后，旧运行的续租与释放不影响新一轮认领", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  try {
    const now = Date.now();
    const created = await plan(repo, now + 3_600_000);
    const claim = (at: number) => repo.runNow(created.automationId, { now: at });
    const old = (await claim(now))!.run;
    const reclaimAt = now + CLAIM_STALE_MS + 1;
    const current = (await claim(reclaimAt))!.run;
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      claimed_at: reclaimAt,
      manual_claim_run_id: current.runId,
    });

    await repo.touchManualClaim(created.automationId, created.workspaceKey, old.runId);
    await repo.releaseManualClaim(created.automationId, created.workspaceKey, old.runId);
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      claimed_at: reclaimAt,
      manual_claim_run_id: current.runId,
    });
    expect(await claim(reclaimAt + 1)).toBeNull();

    await repo.releaseManualClaim(created.automationId, created.workspaceKey, current.runId);
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 0,
      manual_claim_run_id: null,
    });
    expect(await claim(reclaimAt + 2)).not.toBeNull();
  } finally {
    repo.close();
  }
});

it("OW-P064 定时认领清除手动持有者，迟到的手动回执不能释放它", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  try {
    const now = Date.now();
    const created = await plan(repo, now);
    const manual = (await repo.runNow(created.automationId, { now }))!.run;
    const scheduleAt = now + CLAIM_STALE_MS + 1;
    expect(await repo.claimDue(scheduleAt)).toMatchObject([{ automationId: created.automationId }]);
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      manual_claim_run_id: null,
    });

    await repo.releaseManualClaim(created.automationId, created.workspaceKey, manual.runId);
    expect(claimRow(file, created.automationId)).toMatchObject({ running: 1 });
  } finally {
    repo.close();
  }
});

it("OW-P064 升级时只为唯一的在途手动运行补回持有者", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  const now = Date.now();
  const created = await plan(repo, now + 3_600_000);
  const manual = (await repo.runNow(created.automationId, { now }))!.run;
  repo.close();

  const db = new DatabaseSync(file);
  try {
    // 还原到升级前：没有持有者列，也没有本迁移记录。
    db.exec("ALTER TABLE automations DROP COLUMN manual_claim_run_id");
    db.prepare("DELETE FROM tasks_schema_migration WHERE id=?").run(
      "0008_automation_manual_claim_owner",
    );
    await runTasksDatabaseMigrations(db, file);
  } finally {
    db.close();
  }
  expect(claimRow(file, created.automationId)).toMatchObject({
    running: 1,
    manual_claim_run_id: manual.runId,
  });

  const upgraded = new AutomationRepo(file);
  try {
    await upgraded.releaseManualClaim(created.automationId, created.workspaceKey, manual.runId);
    expect(claimRow(file, created.automationId)).toMatchObject({ running: 0 });
  } finally {
    upgraded.close();
  }
});

it.each(["成功", "暂时失败", "永久失败", "退出释放", "跳过重排"] as const)(
  "OW-P064 手动运行接管后，迟到的定时%s保留手动运行的锁",
  async (outcome) => {
    const file = join(root, "tasks.sqlite");
    const repo = new AutomationRepo(file);
    try {
      const now = Date.now();
      const a = await plan(repo, now);
      const runId = await recordDue(repo, now);
      const takeOverAt = now + CLAIM_STALE_MS + 1;
      // OW-P073：旧调度器退出并交还持有权后，手动入口才能安全接管。
      await repo.releaseClaim(a.automationId, runId);
      const manual = (await repo.runNow(a.automationId, { now: takeOverAt }))!.run;
      const at = takeOverAt + 10;
      if (outcome === "成功") {
        await repo.settleScheduledRun(runId, { ok: true, sessionId: "scheduled", at });
        const result = await repo.get(a.automationId);
        expect(result?.runCount).toBe(1);
        expect(result?.nextRunAt).toBeGreaterThan(at);
      } else if (outcome === "退出释放") {
        await repo.releaseClaim(a.automationId, runId);
      } else if (outcome === "跳过重排") {
        await repo.skipAndReschedule({
          automationId: a.automationId,
          runId,
          workspaceKey: a.workspaceKey,
          scheduledAt: now,
          reason: "missed",
          nextRunAt: at + 3_600_000,
        });
      } else {
        const kind = outcome === "暂时失败" ? "transient" : "permanent";
        await repo.settleScheduledRun(runId, { ok: false, kind, error: "late", at });
        expect((await repo.getRun(runId))?.dispatchStatus).toBe("failed_to_dispatch");
      }
      expect(claimRow(file, a.automationId)).toMatchObject({
        running: 1,
        claimed_at: takeOverAt,
        manual_claim_run_id: manual.runId,
      });
      expect(await repo.runNow(a.automationId, { now: at + 1 })).toBeNull();
      await repo.releaseManualClaim(a.automationId, a.workspaceKey, manual.runId);
      expect(claimRow(file, a.automationId)).toMatchObject({
        running: 0,
        claimed_at: null,
        manual_claim_run_id: null,
      });
      expect(await repo.runNow(a.automationId, { now: at + 2 })).not.toBeNull();
    } finally {
      repo.close();
    }
  },
);

it("OW-P064 超时回收与重置同步清除旧的 manual_claim_run_id", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  try {
    const now = Date.now();
    const first = await plan(repo, now + 3_600_000);
    const second = await plan(repo, now + 3_600_000);
    await repo.runNow(first.automationId, { now });
    await repo.runNow(second.automationId, { now });

    // 认领其他任务时触发批量超时回收，被回收的另一行须同步清空 manual_claim_run_id。
    const recoverAt = now + CLAIM_STALE_MS + 1;
    await repo.runNow(first.automationId, { now: recoverAt });
    expect(claimRow(file, second.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      manual_claim_run_id: null,
    });

    // restart 重置已超时的旧手动认领时清空 manual_claim_run_id；若手动运行仍在途则保留单飞锁。
    await repo.restart(first.automationId, {
      nextRunAt: recoverAt + 3_600_000,
      now: recoverAt + 10,
    });
    expect(claimRow(file, first.automationId)).toMatchObject({
      running: 1,
      claimed_at: recoverAt,
    });
    expect(claimRow(file, first.automationId).manual_claim_run_id).toBeTruthy();

    await repo.restart(first.automationId, {
      nextRunAt: recoverAt + 7_200_000,
      now: recoverAt + CLAIM_STALE_MS + 1,
    });
    expect(claimRow(file, first.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      manual_claim_run_id: null,
    });
  } finally {
    repo.close();
  }
});

it("OW-P064 截止时间收口与 Zbot 迟到跳过回执均不释放仍在途的手动锁，且正常推进排期", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  try {
    const now = Date.now();
    // 1. endAt 边界：在 endAt 前触发的手动运行仍在途时，claimDue 收口计划终态但不得抹掉手动锁。
    const expiring = await repo.create(
      {
        workspacePath: root,
        title: "临期计划",
        prompt: "核对",
        cronExpr: "0 * * * *",
        recurring: true,
        endAt: now + 50,
      },
      { nextRunAt: now + 3_600_000 },
    );
    const activeManual = (await repo.runNow(expiring.automationId, { now: now + 10 }))!.run;
    expect(await repo.claimDue(now + 100)).toEqual([]);
    expect((await repo.get(expiring.automationId))?.lifecycleStatus).toBe("completed");
    expect(claimRow(file, expiring.automationId)).toMatchObject({
      running: 1,
      claimed_at: now + 10,
      manual_claim_run_id: activeManual.runId,
    });
    expect(await repo.runNow(expiring.automationId, { now: now + 110 })).toBeNull();
    // 若该手动运行最终超时崩溃，后续 claimDue 的超时回收仍会清空 manual_claim_run_id。
    expect(await repo.claimDue(now + 10 + CLAIM_STALE_MS + 1)).toEqual([]);
    expect(claimRow(file, expiring.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      manual_claim_run_id: null,
    });

    // 2. Zbot 迟到跳过回执：定时认领超时并被手动立即运行接管后，skipClaimedZbotRun 推进排期但保留手动锁。
    const zbotPlan = await plan(repo, now);
    const scheduledRunId = `${zbotPlan.automationId}:${now}`;
    expect(await repo.claimDue(now)).toMatchObject([{ automationId: zbotPlan.automationId }]);
    await repo.upsertRunClaimed({
      runId: scheduledRunId,
      automationId: zbotPlan.automationId,
      workspaceKey: zbotPlan.workspaceKey,
      scheduledAt: now,
      trigger: "schedule",
    });
    const takeOverAt = now + CLAIM_STALE_MS + 1;
    await repo.releaseClaim(zbotPlan.automationId, scheduledRunId);
    const zbotManual = (await repo.runNow(zbotPlan.automationId, { now: takeOverAt }))!.run;
    await repo.skipClaimedZbotRun(scheduledRunId, "zbot.schedule.unbound", takeOverAt + 10);
    expect(claimRow(file, zbotPlan.automationId)).toMatchObject({
      running: 1,
      claimed_at: takeOverAt,
      manual_claim_run_id: zbotManual.runId,
    });
    const updatedZbotPlan = await repo.get(zbotPlan.automationId);
    expect(updatedZbotPlan?.nextRunAt).toBeGreaterThan(takeOverAt);
    await repo.releaseManualClaim(zbotPlan.automationId, zbotPlan.workspaceKey, zbotManual.runId);
    // 手动锁释放后，已记为 skipped 的旧槽位不得再次被 claimDue 重复认领。
    expect(await repo.claimDue(takeOverAt + 20)).toEqual([]);
  } finally {
    repo.close();
  }
});

it("OW-P064 手动运行先释放锁，迟到的定时跳过回执仍结算原重试槽位一次", async () => {
  const repo = new AutomationRepo(join(root, "tasks.sqlite"));
  try {
    const now = new Date(2026, 0, 6, 12).getTime();
    const created = await plan(repo, now);
    const { automationId, workspaceKey } = created;
    const claim = {
      automationId,
      workspaceKey,
      runId: automationId + ":" + now,
      scheduledAt: now,
      trigger: "schedule" as const,
    };
    await repo.claimDue(now);
    await repo.upsertRunClaimed(claim);
    await repo.settleScheduledRun(claim.runId, {
      ok: false,
      kind: "transient",
      error: "retry",
      at: now + 1,
    });
    const retryAt = (await repo.get(automationId))!.retryAt!;
    await repo.claimDue(retryAt);
    await repo.upsertRunClaimed(claim);
    const later = retryAt + CLAIM_STALE_MS + 1;
    await repo.releaseClaim(automationId, claim.runId);
    const manual = (await repo.runNow(automationId, { now: later }))!.run;
    await repo.markManualRunDispatched({ runId: manual.runId, dispatchedAt: later + 1 });
    await repo.releaseManualClaim(automationId, workspaceKey, manual.runId);
    await repo.skipClaimedZbotRun(claim.runId, "zbot.schedule.unbound", later + 2);
    const after = await repo.get(automationId);
    expect((await repo.getRun(claim.runId))?.dispatchStatus).toBe("skipped");
    expect(after?.nextRunAt).toBeGreaterThan(later);
    expect(after?.dispatchAttempts).toBe(0);
    expect(await repo.claimDue(later + 3)).toEqual([]);
    await repo.skipClaimedZbotRun(claim.runId, "duplicate", later + 4);
    expect((await repo.get(automationId))?.nextRunAt).toBe(after?.nextRunAt);
  } finally {
    repo.close();
  }
});

it("OW-P073 两个连接重放同一定时成功回执只消费一次 maxRuns", async () => {
  const file = join(root, "tasks.sqlite"),
    first = new AutomationRepo(file),
    second = new AutomationRepo(file);
  const now = Date.now();
  try {
    const a = await first.create(
      {
        workspacePath: root,
        title: "two",
        prompt: "run",
        cronExpr: "0 * * * *",
        recurring: false,
        maxRuns: 2,
      },
      { nextRunAt: now },
    );
    const runId = a.automationId + ":" + now;
    await first.claimDue(now);
    await first.upsertRunClaimed({
      automationId: a.automationId,
      workspaceKey: a.workspaceKey,
      runId,
      trigger: "schedule",
      scheduledAt: now,
    });
    const ok = { ok: true as const, sessionId: "sess_a", at: now + 1 };
    await Promise.all([first.settleScheduledRun(runId, ok), second.settleScheduledRun(runId, ok)]);
    await first.settleScheduledRun(runId, {
      ok: false,
      kind: "permanent",
      error: "late",
      at: now + 2,
    });
    expect(await first.get(a.automationId)).toMatchObject({
      runCount: 1,
      enabled: true,
      lifecycleStatus: "active",
    });
    expect((await first.getRun(runId))?.dispatchStatus).toBe("dispatched");
  } finally {
    first.close();
    second.close();
  }
});

it.each(["正常认领", "已过触发窗口"])(
  "OW-P073 恢复旧库已派发的槽位，仅补记一次计数（%s）",
  async (mode) => {
    const repo = new AutomationRepo(join(root, "tasks.sqlite"));
    const now = Date.now();
    try {
      const a = await plan(repo, now);
      const claim = {
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        runId: a.automationId + ":" + now,
        scheduledAt: now,
        trigger: "schedule" as const,
      };
      await repo.claimDue(now);
      await repo.upsertRunClaimed(claim);
      // 旧版分两次提交，进程可能在写下历史后、递增计划计数前退出。
      await repo.markRunDispatch({
        runId: claim.runId,
        dispatchStatus: "dispatched",
        sessionId: "done",
      });
      await repo.releaseClaim(a.automationId, claim.runId);
      await repo.claimDue(now + 1);
      const missed = {
        ...claim,
        reason: "computer_asleep_or_app_not_running",
        nextRunAt: now + 60_000,
      };
      if (mode === "正常认领") expect(await repo.upsertRunClaimed(claim)).toBe(false);
      else await repo.skipAndReschedule(missed);
      const recovered = await repo.get(a.automationId);
      expect(recovered?.runCount).toBe(1);
      expect(recovered?.nextRunAt).toBeGreaterThan(now);
      // 同一条迟到的跳过决议既不能改写历史，也不能覆盖刚算好的下一个触发时间。
      await repo.skipAndReschedule(missed);
      expect(await repo.get(a.automationId)).toMatchObject({
        runCount: 1,
        nextRunAt: recovered?.nextRunAt,
      });
      expect(await repo.getRun(claim.runId)).toMatchObject({
        dispatchStatus: "dispatched",
        sessionId: "done",
      });
    } finally {
      repo.close();
    }
  },
);

it("OW-P064 调度器释放后收到同槽位 skip，重复回执和已改期计划均安全", async () => {
  const repo = new AutomationRepo(join(root, "tasks.sqlite")),
    now = new Date(2026, 0, 6, 12).getTime();
  try {
    for (const rescheduled of [false, true]) {
      const a = await plan(repo, now);
      const runId = a.automationId + ":" + now;
      await repo.claimDue(now);
      await repo.upsertRunClaimed({
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        runId,
        trigger: "schedule",
        scheduledAt: now,
      });
      await repo.releaseClaim(a.automationId, runId);
      if (rescheduled)
        await repo.restart(a.automationId, { nextRunAt: now + 42_000, now: now + 1 });
      await repo.skipClaimedZbotRun(runId, "unbound", now + 2);
      await repo.skipClaimedZbotRun(runId, "duplicate", now + 3);
      expect((await repo.getRun(runId))?.dispatchStatus).toBe("skipped");
      const slot = (await repo.get(a.automationId))?.nextRunAt;
      if (rescheduled) expect(slot).toBe(now + 42_000);
      else expect(slot).toBeGreaterThan(now + 3);
      expect(await repo.claimDue(now + 4)).toEqual([]);
    }
  } finally {
    repo.close();
  }
});

it("OW-P073 定时派发在途期间改期或截止，回执结算后释放旧定时单飞锁且保护新认领与手动锁", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  const now = new Date(2026, 0, 6, 12).getTime();
  try {
    // 1. 派发在途修改排期：成功、失败与 Zbot 跳过三种回执均释放原定时单飞锁，不阻塞立即运行与新排期。
    for (const outcome of ["ok", "failed", "skipped"] as const) {
      const a = await plan(repo, now);
      const runId = `${a.automationId}:${now}`;
      await repo.claimDue(now);
      await repo.upsertRunClaimed({
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        runId,
        trigger: "schedule",
        scheduledAt: now,
      });
      const nextSlot = now + 60_000;
      await repo.update(
        a.automationId,
        { cronExpr: "*/1 * * * *" },
        { nextRunAt: nextSlot, resetRetry: true },
      );
      if (outcome === "ok") {
        await repo.settleScheduledRun(runId, { ok: true, sessionId: "sess_ok", at: now + 10 });
      } else if (outcome === "failed") {
        await repo.settleScheduledRun(runId, {
          ok: false,
          kind: "transient",
          error: "offline",
          at: now + 10,
        });
      } else {
        await repo.skipClaimedZbotRun(runId, "zbot.schedule.limit", now + 10);
      }
      expect(claimRow(file, a.automationId)).toMatchObject({
        running: 0,
        claimed_at: null,
        manual_claim_run_id: null,
      });
      const manual = await repo.runNow(a.automationId, { now: now + 20 });
      expect(manual).not.toBeNull();
      await repo.releaseManualClaim(a.automationId, a.workspaceKey, manual!.run.runId);
      expect(await repo.claimDue(nextSlot)).toMatchObject([{ automationId: a.automationId }]);
    }

    // 2. 有限次计划在途改期后本次成功达到 maxRuns：收口为 completed 并释放单飞锁。
    const finite = await repo.create(
      {
        workspacePath: root,
        title: "一次有限计划",
        prompt: "执行",
        cronExpr: "0 * * * *",
        recurring: false,
        maxRuns: 1,
      },
      { nextRunAt: now },
    );
    const finiteRunId = `${finite.automationId}:${now}`;
    await repo.claimDue(now);
    await repo.upsertRunClaimed({
      automationId: finite.automationId,
      workspaceKey: finite.workspaceKey,
      runId: finiteRunId,
      trigger: "schedule",
      scheduledAt: now,
    });
    await repo.update(
      finite.automationId,
      { cronExpr: "*/5 * * * *" },
      { nextRunAt: now + 300_000, resetRetry: true },
    );
    await repo.settleScheduledRun(finiteRunId, { ok: true, sessionId: "sess_fin", at: now + 15 });
    expect(await repo.get(finite.automationId)).toMatchObject({
      runCount: 1,
      enabled: false,
      lifecycleStatus: "completed",
    });
    expect(claimRow(file, finite.automationId)).toMatchObject({ running: 0, claimed_at: null });

    // 3. 若旧定时已超时且新一轮定时槽位 S2 已被 claimDue 认领，旧回执不得释放 S2 的在途锁。
    const nextClaimed = await plan(repo, now);
    const oldRunId = `${nextClaimed.automationId}:${now}`;
    await repo.claimDue(now);
    await repo.upsertRunClaimed({
      automationId: nextClaimed.automationId,
      workspaceKey: nextClaimed.workspaceKey,
      runId: oldRunId,
      trigger: "schedule",
      scheduledAt: now,
    });
    const slot2 = now + 60_000;
    await repo.update(
      nextClaimed.automationId,
      { cronExpr: "*/1 * * * *" },
      { nextRunAt: slot2, resetRetry: true },
    );
    const claim2At = now + CLAIM_STALE_MS + 1;
    expect(await repo.claimDue(claim2At)).toMatchObject([
      { automationId: nextClaimed.automationId },
    ]);
    await repo.settleScheduledRun(oldRunId, { ok: true, sessionId: "sess_late", at: claim2At + 5 });
    expect(claimRow(file, nextClaimed.automationId)).toMatchObject({
      running: 1,
      claimed_at: claim2At,
    });
  } finally {
    repo.close();
  }
});

it.each([false, true])("OW-P073 休眠恢复先续租仍在派发的运行（重试 %s）", async (retry) => {
  const file = join(root, "sleep.sqlite");
  const repo = new AutomationRepo(file);
  const host = new AutomationRepo(file);
  try {
    const at = Date.now();
    const a = await plan(repo, at);
    const runId = await recordDue(repo, at);
    let start = at;
    if (retry) {
      await repo.settleScheduledRun(runId, { ok: false, kind: "transient", error: "offline", at });
      start = (await repo.get(a.automationId))!.retryAt!;
      expect((await repo.claimDue(start))[0].scheduledRunId).toBe(runId);
      expect(
        await repo.upsertRunClaimed({
          runId,
          automationId: a.automationId,
          workspaceKey: a.workspaceKey,
          scheduledAt: at,
          trigger: "schedule",
        }),
      ).toBe(true);
    }
    const wake = start + CLAIM_STALE_MS + 1;
    // OW-P073：另一 Host 可能早于调度器从休眠恢复。手动入口不能回收有主的定时锁。
    expect(await host.runNow(a.automationId, { now: wake })).toBeNull();
    expect(await host.claimManualRuns(wake)).toEqual([]);
    expect(claimRow(file, a.automationId).running).toBe(1);
    expect(await repo.claimDue(wake, [runId])).toEqual([]);
    expect(await host.runNow(a.automationId, { now: wake + 1 })).toBeNull();
    await repo.settleScheduledRun(runId, { ok: true, sessionId: "sent", at: wake + 2 });
    expect(await repo.getRun(runId)).toMatchObject({
      dispatchStatus: "dispatched",
      sessionId: "sent",
    });
    expect(await repo.getScheduledRunCount(a.automationId)).toBe(1);
  } finally {
    repo.close();
    host.close();
  }
});

it("OW-P073 在途历史不可手动或定期清理，回执仍能计数和释放持有者", async () => {
  const repo = new AutomationRepo(join(root, "history.sqlite"));
  try {
    const at = Date.now();
    const a = await plan(repo, at);
    const runId = await recordDue(repo, at);
    await repo.deleteRun(runId, a.workspaceKey);
    expect((await repo.getRun(runId))?.dispatchStatus).toBe("claimed");
    expect(await repo.pruneRuns(-1)).toBe(0);
    await repo.settleScheduledRun(runId, { ok: true, at: at + 1, sessionId: "sent" });
    expect(await repo.getScheduledRunCount(a.automationId)).toBe(1);
    expect(await repo.runNow(a.automationId, { now: at + 2 })).not.toBeNull();
    await repo.deleteRun(runId, a.workspaceKey);
    expect(await repo.getRun(runId)).toBeNull();
  } finally {
    repo.close();
  }
});

it.each(["改期", "截止"])("OW-P073 重试在途%s后成功时清理自己的旧错误", async (edit) => {
  const repo = new AutomationRepo(join(root, "edit.sqlite"));
  try {
    const at = Date.now();
    const a = await repo.create(
      {
        workspacePath: root,
        title: "跟进",
        prompt: "核对",
        cronExpr: "0 * * * *",
        recurring: true,
        ...(edit === "截止" ? { endAt: at + 40_000 } : {}),
      },
      { nextRunAt: at },
    );
    const runId = await recordDue(repo, at);
    await repo.settleScheduledRun(runId, { ok: false, kind: "transient", error: "offline", at });
    await repo.claimDue(at + 31_000);
    await repo.upsertRunClaimed({
      runId,
      automationId: a.automationId,
      workspaceKey: a.workspaceKey,
      scheduledAt: at,
      trigger: "schedule",
    });
    if (edit === "截止") await repo.claimDue(at + 41_000);
    else await repo.update(a.automationId, {}, { nextRunAt: at + 500_000, resetRetry: true });
    await repo.settleScheduledRun(runId, { ok: true, sessionId: "sent", at: at + 42_000 });
    expect(await repo.get(a.automationId)).toMatchObject({
      runCount: 1,
      dispatchAttempts: 0,
      lastError: undefined,
      lifecycleStatus: edit === "截止" ? "completed" : "active",
      nextRunAt: edit === "截止" ? undefined : at + 500_000,
    });
    expect((await repo.get(a.automationId))?.dispatchStatus).not.toBe("claimed");
  } finally {
    repo.close();
  }
});

it.each(["missed", "zbot"])("OW-P073 跳过最后一轮立即结束计划 %s", async (source) => {
  const repo = new AutomationRepo(join(root, "skip.sqlite"));
  try {
    const at = new Date(2026, 0, 6, 11, 0).getTime();
    const a = await repo.create(
      {
        workspacePath: root,
        title: "临期",
        prompt: "记录",
        cronExpr: "0 * * * *",
        recurring: true,
        endAt: at + 60_000,
      },
      { nextRunAt: at },
    );
    const runId = await recordDue(repo, at);
    if (source === "missed")
      await repo.skipAndReschedule({
        runId,
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        scheduledAt: at,
        nextRunAt: at + 3_600_000,
        reason: "missed",
      });
    else await repo.skipClaimedZbotRun(runId, "zbot.schedule.limit", at);
    expect(await repo.get(a.automationId)).toMatchObject({
      lifecycleStatus: "completed",
      enabled: false,
      nextRunAt: undefined,
      runCount: 0,
    });
  } finally {
    repo.close();
  }
});

it("OW-P073 恢复旧终态遇到改期只释放原锁，不覆盖新排期", async () => {
  const file = join(root, "recover.sqlite");
  const repo = new AutomationRepo(file);
  try {
    const at = Date.now(),
      a = await plan(repo, at);
    const runId = await recordDue(repo, at);
    await repo.markRunDispatch({ runId, dispatchStatus: "dispatched", sessionId: "sent" });
    await repo.releaseClaim(a.automationId, runId);
    await repo.claimDue(at + 1);
    await repo.update(a.automationId, {}, { nextRunAt: at + 500_000, resetRetry: true });
    expect(
      await repo.upsertRunClaimed({
        runId,
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        trigger: "schedule",
        scheduledAt: at,
      }),
    ).toBe(false);
    expect(claimRow(file, a.automationId).running).toBe(0);
    expect((await repo.get(a.automationId))?.nextRunAt).toBe(at + 500_000);
  } finally {
    repo.close();
  }
});

it.each(["改期", "截止", "原位恢复", "手动"] as const)(
  "OW-P073 退出后只允许清理失去持有者且无法恢复的过期记录 %s",
  async (edit) => {
    const at = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    const repo = new AutomationRepo(join(root, "abandoned.sqlite"));
    try {
      const a = await repo.create(
        {
          workspacePath: root,
          title: "跟进",
          prompt: "核对",
          cronExpr: "0 * * * *",
          recurring: true,
          ...(edit === "截止" ? { endAt: at + 1 } : {}),
        },
        { nextRunAt: at },
      );
      const runId =
        edit === "手动"
          ? (await repo.runNow(a.automationId, { now: at }))!.run.runId
          : await recordDue(repo, at);
      if (edit === "改期") await repo.update(a.automationId, {}, { nextRunAt: at + 3_600_000 });
      if (edit === "截止") await repo.claimDue(at + 2, [runId]);
      clock.mockReturnValue(at + CLAIM_STALE_MS + 1);
      const canClean = async () => (await repo.listRuns(a.automationId))[0]?.canDelete === true;
      expect(await canClean()).toBe(false);
      expect(await repo.pruneRuns(0)).toBe(0);
      if (edit === "手动") await repo.releaseManualClaim(a.automationId, a.workspaceKey, runId);
      else await repo.releaseClaim(a.automationId, runId);
      const abandoned = edit === "改期" || edit === "截止";
      expect(await canClean()).toBe(abandoned);
      if (edit === "截止") expect(await repo.pruneRuns(0)).toBe(1);
      else await repo.deleteRun(runId, a.workspaceKey);
      expect((await repo.getRun(runId)) === null).toBe(abandoned);
    } finally {
      clock.mockRestore();
      repo.close();
    }
  },
);

// OW-P080：原库可留有已执行但派发回执未写入的运行。用独立连接模拟旧版退出后的持久状态。
function legacyOutcome(file: string, runId: string, outcome: string) {
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE automation_runs SET outcome=? WHERE run_id=?").run(outcome, runId);
  } finally {
    db.close();
  }
}

it.each(["succeeded", "stopped"] as const)(
  "OW-P080 手动 %s 但丢失回执，重启后不重派、不消耗定时次数",
  async (outcome) => {
    const file = join(root, "manual-restart.sqlite");
    const host = new AutomationRepo(file);
    const start = Date.now();
    const a = await plan(host, start + 3600000);
    const runId = (await host.runNow(a.automationId, { now: start }))!.run.runId;
    host.close();
    legacyOutcome(file, runId, outcome);
    const scheduler = new AutomationRepo(file);
    const second = new AutomationRepo(file);
    try {
      const wake = start + CLAIM_STALE_MS + 1;
      expect(await scheduler.claimManualRuns(wake)).toEqual([]);
      expect(await second.claimManualRuns(wake + CLAIM_STALE_MS)).toEqual([]);
      expect(await scheduler.getRun(runId)).toMatchObject({
        outcome,
        dispatchStatus: "dispatched",
        attempts: 1,
      });
      expect(await scheduler.get(a.automationId)).toMatchObject({
        runCount: 1,
        nextRunAt: a.nextRunAt,
      });
      expect(await scheduler.getScheduledRunCount(a.automationId)).toBe(0);
      await second.markManualRunDispatched({ runId, dispatchedAt: wake, sessionId: "late" });
      await second.markRunDispatch({
        runId,
        dispatchStatus: "failed_to_dispatch",
        error: "迟到的失败",
      });
      expect(await scheduler.get(a.automationId)).toMatchObject({ runCount: 1 });
      expect(await scheduler.getRun(runId)).toMatchObject({
        outcome,
        dispatchStatus: "dispatched",
      });
    } finally {
      scheduler.close();
      second.close();
    }
  },
);

it.each(["重试", "错过时间窗", "助理跳过"] as const)(
  "OW-P080 定时已执行但丢失回执，%s 不覆盖结果且只推进一次",
  async (action) => {
    const file = join(root, "scheduled-restart.sqlite");
    const scheduler = new AutomationRepo(file);
    const host = new AutomationRepo(file);
    const start = Date.now();
    const a = await plan(scheduler, start);
    const runId = await recordDue(scheduler, start);
    legacyOutcome(file, runId, "succeeded");
    const wake = start + CLAIM_STALE_MS + 1;
    try {
      const input = {
        automationId: a.automationId,
        workspaceKey: a.workspaceKey,
        runId,
        scheduledAt: start,
      };
      if (action === "重试")
        expect(await host.upsertRunClaimed({ ...input, trigger: "schedule" })).toBe(false);
      else if (action === "错过时间窗")
        await host.skipAndReschedule({
          ...input,
          nextRunAt: wake,
          reason: "computer_asleep_or_app_not_running",
        });
      else await host.skipClaimedZbotRun(runId, "zbot.schedule.unbound", wake);
      expect(await scheduler.getRun(runId)).toMatchObject({
        outcome: "succeeded",
        dispatchStatus: "dispatched",
      });
      const counted = await scheduler.get(a.automationId);
      expect(counted).toMatchObject({ runCount: 1, dispatchStatus: "dispatched" });
      expect(claimRow(file, a.automationId).running).toBe(0);
      expect(await scheduler.getScheduledRunCount(a.automationId)).toBe(1);
      expect(counted!.nextRunAt).toBeGreaterThan(start);
      const owner = (await host.runNow(a.automationId, { now: wake }))!.run.runId;
      await scheduler.settleScheduledRun(runId, { ok: true, sessionId: "late", at: wake });
      await scheduler.settleScheduledRun(runId, {
        ok: false,
        kind: "transient",
        error: "late",
        at: wake + 1,
      });
      expect(await scheduler.get(a.automationId)).toMatchObject({
        runCount: 1,
        nextRunAt: counted!.nextRunAt,
      });
      expect(claimRow(file, a.automationId).manual_claim_run_id).toBe(owner);
    } finally {
      host.close();
      scheduler.close();
    }
  },
);

it.each(["running", "failed"] as const)(
  "OW-P080 仅有 %s 且没有会话执行证据的旧行不能推断已接纳",
  async (outcome) => {
    const file = join(root, "uncertain.sqlite");
    const repo = new AutomationRepo(file);
    try {
      const now = Date.now();
      const a = await plan(repo, now + 3600000);
      const runId = (await repo.runNow(a.automationId, { now }))!.run.runId;
      await repo.markRunOutcome(runId, outcome);
      const updatedAt = (await repo.getRun(runId))!.updatedAt;
      expect(await repo.claimManualRuns(updatedAt + CLAIM_STALE_MS + 1)).toMatchObject([
        { run: { runId } },
      ]);
      expect((await repo.get(a.automationId))?.runCount).toBe(0);
    } finally {
      repo.close();
    }
  },
);

it.each(["manual", "schedule"] as const)(
  "OW-P080 %s 真实终态落库后计数写入异常，再次启动只补结算",
  async (trigger) => {
    const file = join(root, "count-failure.sqlite");
    const before = new AutomationRepo(file);
    const now = Date.now();
    const a = await plan(before, trigger === "manual" ? now + 3600000 : now);
    const runId =
      trigger === "manual"
        ? (await before.runNow(a.automationId, { now }))!.run.runId
        : await recordDue(before, now);
    const connection = new DatabaseSync(file);
    try {
      connection.exec(
        "CREATE TRIGGER reject_count BEFORE UPDATE OF run_count ON automations BEGIN SELECT RAISE(ABORT, 'count unavailable'); END",
      );
      await expect(
        before.markRunOutcome(runId, "failed", "实际执行失败", "worker"),
      ).rejects.toThrow("count unavailable");
      expect(await before.getRun(runId)).toMatchObject({
        dispatchStatus: "claimed",
        outcome: "failed",
        error: "实际执行失败",
        sessionId: "worker",
      });
      expect((await before.get(a.automationId))?.runCount).toBe(0);
      connection.exec("DROP TRIGGER reject_count");
    } finally {
      connection.close();
      before.close();
    }
    const after = new AutomationRepo(file);
    try {
      const wake = (await after.getRun(runId))!.updatedAt + CLAIM_STALE_MS + 1;
      if (trigger === "manual") {
        expect(await after.claimManualRuns(wake)).toEqual([]);
      } else {
        expect((await after.claimDue(wake))[0]?.scheduledRunId).toBe(runId);
        await after.skipAndReschedule({
          runId,
          automationId: a.automationId,
          workspaceKey: a.workspaceKey,
          scheduledAt: now,
          nextRunAt: null,
          reason: "timeout",
        });
      }
      expect(await after.getRun(runId)).toMatchObject({
        dispatchStatus: "dispatched",
        outcome: "failed",
        sessionId: "worker",
        error: "实际执行失败",
      });
      expect((await after.get(a.automationId))?.runCount).toBe(1);
      expect(await after.getScheduledRunCount(a.automationId)).toBe(trigger === "manual" ? 0 : 1);
    } finally {
      after.close();
    }
  },
);

it("OW-P080 另一连接的执行终态和成功回执交错，两种顺序均保留执行失败原因和唯一计数", async () => {
  const file = join(root, "terminal-and-ack.sqlite");
  const host = new AutomationRepo(file),
    scheduler = new AutomationRepo(file);
  try {
    for (const first of ["terminal", "receipt"]) {
      const now = Date.now();
      const a = await plan(host, now);
      const runId = await recordDue(scheduler, now);
      const accept = () =>
        scheduler.settleScheduledRun(runId, { ok: true, at: now, sessionId: "worker" });
      const finish = () => host.markRunOutcome(runId, "failed", "工具执行失败", "worker");
      await Promise.all(first === "terminal" ? [finish(), accept()] : [accept(), finish()]);
      await scheduler.skipClaimedZbotRun(runId, "late", now + 1);
      await host.markRunOutcome(runId, "running");
      expect(await scheduler.getRun(runId)).toMatchObject({
        outcome: "failed",
        dispatchStatus: "dispatched",
        error: "工具执行失败",
      });
      expect((await host.get(a.automationId))?.runCount).toBe(1);
      expect(await host.getScheduledRunCount(a.automationId)).toBe(1);
      await host.delete(a.automationId);
    }
  } finally {
    scheduler.close();
    host.close();
  }
});

it.each(["claimDue", "claimManualRuns"] as const)(
  "OW-P073 %s 休眠唤醒先续租仍在途的手动运行",
  async (method) => {
    const file = join(root, "manual-wake.sqlite");
    const repo = new AutomationRepo(file);
    try {
      const at = Date.now(),
        wake = at + CLAIM_STALE_MS + 1;
      const a = await plan(repo, wake);
      const manual = (await repo.runNow(a.automationId, { now: at }))!;
      expect(await repo[method](wake, [manual.run.runId])).toEqual([]);
      expect(claimRow(file, a.automationId)).toMatchObject({
        manual_claim_run_id: manual.run.runId,
        claimed_at: wake,
      });
      expect(await repo.claimDue(wake + 1)).toEqual([]);
      expect(await repo.claimDue(wake + CLAIM_STALE_MS + 1)).toHaveLength(1);
    } finally {
      repo.close();
    }
  },
);

// OW-P064：Host 直接派发没有进入调度器的 inFlight。休眠也会暂停 Host 心跳，
// 因而两处轮询和另一个窗口的用户操作都需要核对实际持有者。
it.each([false, true])("OW-P064 Host 直派跨休眠保留手动认领（已接纳 %s）", async (accepted) => {
  const file = join(root, "host-wake.sqlite");
  const host = new AutomationRepo(file);
  const peer = new AutomationRepo(file);
  const now = Date.now(),
    wake = now + CLAIM_STALE_MS + 5_000;
  try {
    const a = await plan(host, wake);
    const { run } = (await host.runNow(a.automationId, { now }))!;
    const release = await host.holdManualClaim(
      a.automationId,
      a.workspaceKey,
      run.runId,
      run.attempts,
    );
    try {
      await host.markRunOutcome(run.runId, "running");
      if (accepted)
        await host.markManualRunDispatched({
          runId: run.runId,
          sessionId: "queued",
          dispatchedAt: now + 1,
        });
      expect(await peer.claimDue(wake)).toEqual([]);
      expect(await peer.claimManualRuns(wake)).toEqual([]);
      expect(await peer.runNow(a.automationId, { now: wake })).toBeNull();
      await peer.restart(a.automationId, { nextRunAt: wake, now: wake });
      expect(claimRow(file, a.automationId)).toMatchObject({
        running: 1,
        manual_claim_run_id: run.runId,
      });
    } finally {
      await release();
    }
    // 持有者消失后允许恢复。已接纳的运行不能再排队，未接纳的沿用原 ID。
    const recovered = await peer.claimManualRuns(wake + 1);
    expect(recovered.map((item) => item.run.runId)).toEqual(accepted ? [] : [run.runId]);
    expect(await peer.claimDue(wake + 1)).toHaveLength(accepted ? 1 : 0);
    await expect(
      host.holdManualClaim(a.automationId, a.workspaceKey, run.runId, run.attempts),
    ).rejects.toThrow();
  } finally {
    peer.close();
    host.close();
  }
});

it.each([false, true])("OW-P064 直派取锁失败只结算当前尝试（已被接管 %s）", async (takenOver) => {
  const file = join(root, "manual-lock-failure.sqlite");
  const host = new AutomationRepo(file);
  const scheduler = new AutomationRepo(file);
  const now = Date.now(),
    wake = now + CLAIM_STALE_MS + 1;
  try {
    const a = await plan(host, wake + 3_600_000);
    const { run } = (await host.runNow(a.automationId, { now }))!;
    if (takenOver) expect(await scheduler.claimManualRuns(wake)).toHaveLength(1);
    const error = Object.assign(new Error("fixture lock unavailable"), { code: "EACCES" });
    const lock = vi.spyOn(sharedNode, "acquireFileLock").mockRejectedValueOnce(error);
    try {
      await expect(
        host.holdManualClaim(a.automationId, a.workspaceKey, run.runId, run.attempts),
      ).rejects.toBe(error);
    } finally {
      lock.mockRestore();
    }
    expect(await host.getRun(run.runId)).toMatchObject({
      attempts: takenOver ? 2 : 1,
      dispatchStatus: takenOver ? "claimed" : "failed_to_dispatch",
    });
    expect(claimRow(file, a.automationId).manual_claim_run_id).toBe(takenOver ? run.runId : null);
    expect(await scheduler.claimManualRuns(wake + 1)).toEqual([]);
    const retry = await host.runNow(a.automationId, { now: wake + 2 });
    if (takenOver) expect(retry).toBeNull();
    else expect(retry?.run.runId).toBeTruthy();
  } finally {
    scheduler.close();
    host.close();
  }
});

it("OW-P064 迟到的直派不能接管另一工作区或已被调度器重领的同一运行", async () => {
  const repo = new AutomationRepo(join(root, "manual-attempt.sqlite"));
  try {
    const now = Date.now();
    const a = await plan(repo, now + 3_600_000);
    const { run } = (await repo.runNow(a.automationId, { now }))!;
    await expect(repo.holdManualClaim(a.automationId, "other", run.runId)).rejects.toThrow();
    const [retry] = await repo.claimManualRuns(now + CLAIM_STALE_MS + 1);
    expect(retry!.run.runId).toBe(run.runId);
    await expect(
      repo.holdManualClaim(a.automationId, a.workspaceKey, run.runId, run.attempts),
    ).rejects.toThrow();
    const release = await repo.holdManualClaim(
      a.automationId,
      a.workspaceKey,
      run.runId,
      retry!.run.attempts,
    );
    await release();
  } finally {
    repo.close();
  }
});

it.each([true, false])("OW-P080 跳过时保留原因，不保留或接纳 running（先到 %s）", async (early) => {
  const repo = new AutomationRepo(join(root, "skipped.sqlite"));
  try {
    const now = Date.now();
    await plan(repo, now);
    const id = await recordDue(repo, now);
    if (early) await repo.markRunOutcome(id, "running");
    await repo.skipClaimedZbotRun(id, "zbot.schedule.disabled", now + 1);
    if (!early) await repo.markRunOutcome(id, "running");
    const run = await repo.getRun(id);
    expect(run).toMatchObject({ dispatchStatus: "skipped", error: "zbot.schedule.disabled" });
    expect(run?.outcome).not.toBe("running");
  } finally {
    repo.close();
  }
});

it("OW-P080 暂停后仍能恢复已执行但计数失败的定时运行，不复活原排期", async () => {
  const file = join(root, "paused.sqlite");
  const repo = new AutomationRepo(file);
  const at = Date.now();
  try {
    const a = await plan(repo, at);
    const id = await recordDue(repo, at);
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "CREATE TRIGGER no_count BEFORE UPDATE OF run_count ON automations BEGIN SELECT RAISE(ABORT,'count unavailable'); END",
      );
      await expect(repo.markRunOutcome(id, "succeeded", undefined, "worker")).rejects.toThrow(
        "count unavailable",
      );
      await repo.pause(a.automationId);
      const other = await plan(repo, at + 1);
      expect((await repo.claimDue(at + 1)).map((row) => row.automationId)).toEqual([
        other.automationId,
      ]);
      await repo.pause(other.automationId);
      expect((await repo.getRun(id))?.dispatchStatus).toBe("claimed");
      db.exec("DROP TRIGGER no_count");
    } finally {
      db.close();
    }
    await repo.pause(a.automationId);
    for (const when of [at + CLAIM_STALE_MS + 1, at + CLAIM_STALE_MS + 2]) {
      expect(await repo.claimDue(when)).toEqual([]);
      expect(await repo.getRun(id)).toMatchObject({
        outcome: "succeeded",
        dispatchStatus: "dispatched",
      });
      expect(await repo.get(a.automationId)).toMatchObject({ enabled: false, runCount: 1 });
    }
  } finally {
    repo.close();
  }
});

it.each(["schedule", "manual"] as const)(
  "OW-P080 %s 派发失败不会留下提前写入的 running 或被迟到通知复活",
  async (trigger) => {
    const repo = new AutomationRepo(join(root, "dispatch-failed.sqlite"));
    const now = Date.now();
    try {
      const a = await plan(repo, now);
      const id =
        trigger === "schedule"
          ? await recordDue(repo, now)
          : (await repo.runNow(a.automationId, { now }))!.run.runId;
      await repo.markRunOutcome(id, "running");
      if (trigger === "schedule")
        await repo.settleScheduledRun(id, {
          ok: false,
          kind: "transient",
          error: "rejected",
          at: now + 1,
        });
      else
        await repo.markRunDispatch({
          runId: id,
          dispatchStatus: "failed_to_dispatch",
          error: "rejected",
        });
      await repo.markRunOutcome(id, "running");
      const run = await repo.getRun(id);
      expect(run).toMatchObject({ dispatchStatus: "failed_to_dispatch", error: "rejected" });
      expect(run?.outcome).not.toBe("running");
    } finally {
      repo.close();
    }
  },
);

it("OW-P080 单条手动运行计数失败时同批的另一项仍可认领", async () => {
  const file = join(root, "manual-batch.sqlite");
  const repo = new AutomationRepo(file);
  const at = Date.now();
  try {
    const blocked = await plan(repo, at + 3600000);
    const ready = await plan(repo, at + 3600000);
    const id = (await repo.runNow(blocked.automationId, { now: at }))!.run.runId;
    const other = (await repo.runNow(ready.automationId, { now: at + 1 }))!.run.runId;
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "CREATE TRIGGER no_count BEFORE UPDATE OF run_count ON automations BEGIN SELECT RAISE(ABORT,'count unavailable'); END",
      );
      await expect(repo.markRunOutcome(id, "succeeded", undefined, "worker")).rejects.toThrow(
        "count unavailable",
      );
      const wake = (await repo.getRun(id))!.updatedAt + CLAIM_STALE_MS + 5;
      const claimed = await repo.claimManualRuns(wake);
      expect(claimed.map((item) => item.run.runId)).toEqual([other]);
      expect((await repo.getRun(id))?.dispatchStatus).toBe("claimed");
      db.exec("DROP TRIGGER no_count");
      expect(await repo.claimManualRuns(wake + 1)).toEqual([]);
      expect((await repo.get(blocked.automationId))?.runCount).toBe(1);
    } finally {
      db.close();
    }
  } finally {
    repo.close();
  }
});

it("OW-P080 首批定时回执持续写入失败时，下一批仍可恢复", async () => {
  const file = join(root, "scheduled-batches.sqlite");
  const repo = new AutomationRepo(file);
  const at = Date.now();
  try {
    const blocked = await plan(repo, at);
    const ready = await plan(repo, at);
    await repo.pause(blocked.automationId);
    await repo.pause(ready.automationId);
    const db = new DatabaseSync(file);
    try {
      const insert = db.prepare(`INSERT INTO automation_runs
        (run_id, automation_id, workspace_key, scheduled_at, trigger, dispatch_status, outcome, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'schedule', 'claimed', 'succeeded', ?, ?)`);
      for (let i = 0; i <= 64; i++) {
        const owner = i === 64 ? ready : blocked;
        const slot = at - 1000 + i;
        insert.run(
          owner.automationId + ":" + slot,
          owner.automationId,
          owner.workspaceKey,
          slot,
          slot,
          slot,
        );
      }
      db.exec(`CREATE TRIGGER reject_first BEFORE UPDATE OF run_count ON automations
        WHEN (SELECT COUNT(*) FROM automation_runs WHERE automation_id=NEW.automation_id)>1
        BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
      expect(await repo.claimDue(at)).toEqual([]);
      expect(await repo.claimDue(at + 1)).toEqual([]);
      expect((await repo.get(ready.automationId))?.runCount).toBe(1);
      expect((await repo.get(blocked.automationId))?.runCount).toBe(0);
      db.exec("DROP TRIGGER reject_first");
      await repo.claimDue(at + 2);
      expect((await repo.get(blocked.automationId))?.runCount).toBe(64);
    } finally {
      db.close();
    }
  } finally {
    repo.close();
  }
});

// OW-P080：派发回执先记为失败或跳过，匹配到实际执行终态后，统计可能仍写入失败。
for (const trigger of ["manual", "schedule"] as const) {
  it.each(["failed_to_dispatch", "skipped"] as const)(
    `OW-P080 ${trigger} 迟到的执行证据在计数恢复前禁止清理（%s）`,
    async (initial) => {
      const file = join(root, "late-outcome.sqlite");
      const host = new AutomationRepo(file);
      const at = Date.now() - 2_000;
      const a = await plan(host, trigger === "manual" ? at + 3_600_000 : at);
      const id =
        trigger === "manual"
          ? (await host.runNow(a.automationId, { now: at }))!.run.runId
          : await recordDue(host, at);
      const db = new DatabaseSync(file);
      try {
        if (initial === "skipped") await host.skipClaimedZbotRun(id, "skipped", at + 1);
        else if (trigger === "manual") {
          await host.markRunDispatch({ runId: id, dispatchStatus: initial, error: "unavailable" });
          await host.releaseManualClaim(a.automationId, a.workspaceKey, id);
        } else {
          await host.settleScheduledRun(id, {
            ok: false,
            kind: "transient",
            error: "unavailable",
            at: at + 1,
          });
        }
        if (trigger === "schedule") await host.pause(a.automationId);
        expect((await host.listRuns(a.automationId))[0]?.canDelete).toBe(true);
        db.exec(
          "CREATE TRIGGER no_count BEFORE UPDATE OF run_count ON automations BEGIN SELECT RAISE(ABORT,'count unavailable'); END",
        );
        await expect(host.markRunOutcome(id, "failed", "实际执行失败", "worker")).rejects.toThrow(
          "count unavailable",
        );
        expect((await host.listRuns(a.automationId))[0]?.canDelete).toBe(false);
        await host.deleteRun(id, a.workspaceKey);
        expect(await host.getRun(id)).toMatchObject({
          dispatchStatus: initial,
          sessionId: "worker",
        });
        expect(await host.pruneRuns(0)).toBe(0);
        db.exec("DROP TRIGGER no_count");
      } finally {
        db.close();
        host.close();
      }
      const scheduler = new AutomationRepo(file);
      try {
        for (const poll of [at + 3000, at + CLAIM_STALE_MS + 3000]) {
          expect(await scheduler.claimDue(poll)).toEqual([]);
          expect(await scheduler.claimManualRuns(poll)).toEqual([]);
          expect((await scheduler.get(a.automationId))?.runCount).toBe(1);
          expect(await scheduler.getScheduledRunCount(a.automationId)).toBe(
            trigger === "manual" ? 0 : 1,
          );
        }
        expect((await scheduler.listRuns(a.automationId))[0]).toMatchObject({
          dispatchStatus: "dispatched",
          outcome: "failed",
          error: "实际执行失败",
          canDelete: true,
        });
        await scheduler.deleteRun(id, a.workspaceKey);
        expect(await scheduler.getRun(id)).toBeNull();
      } finally {
        scheduler.close();
      }
    },
  );
}

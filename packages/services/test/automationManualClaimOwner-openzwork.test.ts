// OW-P064：手动认领超时后同一计划会被重新认领，旧运行的回执与心跳只能结算它自己的认领。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AutomationRepo, CLAIM_STALE_MS } from "../src/session/automationRepo.js";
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

it("OW-P064 定时认领超时被立即运行接管后，迟到的定时结算与释放不能放开手动锁", async () => {
  const file = join(root, "tasks.sqlite");
  const repo = new AutomationRepo(file);
  try {
    const now = Date.now();
    const created = await plan(repo, now);
    expect(await repo.claimDue(now)).toMatchObject([{ automationId: created.automationId }]);
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      manual_claim_run_id: null,
    });

    // 定时认领超时后被手动立即运行接管。
    const takeOverAt = now + CLAIM_STALE_MS + 1;
    const manual = (await repo.runNow(created.automationId, { now: takeOverAt }))!.run;
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      claimed_at: takeOverAt,
      manual_claim_run_id: manual.runId,
    });

    // 迟到的定时派发成功、失败、退出释放与跳过重排均不得清除手动锁。
    const nextHour = takeOverAt + 3_600_000;
    await repo.markDispatched(created.automationId, {
      dispatchedAt: takeOverAt + 10,
      nextRunAt: nextHour,
    });
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      claimed_at: takeOverAt,
      manual_claim_run_id: manual.runId,
    });
    expect(await repo.runNow(created.automationId, { now: takeOverAt + 20 })).toBeNull();
    // 排期和计数仍准确推进，避免手动释放后同一定时槽位被重复触发。
    const afterDispatch = await repo.get(created.automationId);
    expect(afterDispatch?.runCount).toBe(1);
    expect(afterDispatch?.nextRunAt).toBe(nextHour);

    await repo.markDispatchFailed(created.automationId, {
      failedAt: takeOverAt + 30,
      error: "late transient",
      kind: "transient",
      nextRunAt: nextHour,
    });
    await repo.markDispatchFailed(created.automationId, {
      failedAt: takeOverAt + 40,
      error: "late permanent",
      kind: "permanent",
    });
    await repo.releaseClaim(created.automationId);
    await repo.skipAndReschedule({
      automationId: created.automationId,
      runId: `${created.automationId}:${now}`,
      workspaceKey: created.workspaceKey,
      scheduledAt: now,
      reason: "late skip",
      nextRunAt: nextHour,
    });
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 1,
      claimed_at: takeOverAt,
      manual_claim_run_id: manual.runId,
    });
    expect(await repo.runNow(created.automationId, { now: takeOverAt + 50 })).toBeNull();

    // 只有手动运行自己的释放能放开锁。
    await repo.releaseManualClaim(created.automationId, created.workspaceKey, manual.runId);
    expect(claimRow(file, created.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      manual_claim_run_id: null,
    });
    expect(await repo.runNow(created.automationId, { now: takeOverAt + 60 })).not.toBeNull();
  } finally {
    repo.close();
  }
});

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
    await repo.markDispatchFailed(automationId, {
      kind: "transient",
      error: "retry",
      failedAt: now + 1,
    });
    const retryAt = (await repo.get(automationId))!.retryAt!;
    await repo.claimDue(retryAt);
    await repo.upsertRunClaimed(claim);
    const later = retryAt + CLAIM_STALE_MS + 1;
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

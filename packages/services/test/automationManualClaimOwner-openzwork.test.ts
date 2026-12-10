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

    // restart 重置终态/占用任务时同样清空 manual_claim_run_id。
    await repo.restart(first.automationId, { nextRunAt: recoverAt + 3_600_000 });
    expect(claimRow(file, first.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      manual_claim_run_id: null,
    });
  } finally {
    repo.close();
  }
});

import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolvePluginManifest } from "@zcode/shared/extension-host";
import { createGrantsStore, coversPersistedGrant } from "../src/extensions/grantsStore.js";
import { createZbotAutomationManager } from "../src/extensions/zbot-automation-manager-openzwork.js";
import { checkZbotScheduleAccess } from "../src/extensions/zbot-schedule-openzwork.js";
import { AutomationRepo, CLAIM_STALE_MS } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";

let root: string;
let data: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-schedule-"));
  data = join(root, "plugins", "data", "zbot@zcode-plugins-official");
  await mkdir(join(data, "workspace"), { recursive: true });
  await writeFile(join(data, "state.json"), JSON.stringify({ version: 3, brainId: "sess_core" }));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("只检查核心会话的定时，撤权、停用、身份未就绪都不能提交输入", async () => {
  const current = vi.fn(async () => true);
  const check = (workspacePath: string, targetTaskId?: string) =>
    checkZbotScheduleAccess({ workspacePath, targetTaskId }, data, current);
  const workspace = join(data, "workspace");
  await check(root, "sess_core");
  await check(workspace, "sess_other");
  await writeFile(
    join(data, "state.json"),
    JSON.stringify({ brainId: "sess_core", retiredBrainIds: ["sess_retired"] }),
  );
  await expect(check(workspace, "sess_retired")).rejects.toThrow("原核心");
  expect(await check(workspace, "sess_ordinary")).toBe(false);
  await check(workspace);
  expect(current).not.toHaveBeenCalled();
  await check(workspace, "sess_core");
  expect(current).toHaveBeenCalledOnce();
  current.mockResolvedValue(false);
  await expect(check(workspace, "sess_core")).rejects.toThrow("授权");
  await writeFile(join(data, "state.json"), "{}");
  await expect(check(workspace, "sess_core")).rejects.toThrow("归属");
});

it("另一个桌面窗口撤销写授权后，旧窗口的有效快照不能继续派发", async () => {
  const filePath = join(root, "grants.json");
  const deps = { filePath, logger: { info: vi.fn(), warn: vi.fn() } };
  const id = "zbot@zcode-plugins-official";
  const manifest = {
    name: "zbot",
    version: "1.0.0",
    extension: {
      main: "./dist/extension.js",
      engines: { zcode: "^1.6.0" },
      grants: ["sessions.write"],
      protocols: { sessions: 1 },
    },
  };
  await mkdir(join(data, ".zcode-plugin"), { recursive: true });
  await writeFile(join(data, ".zcode-plugin", "plugin.json"), JSON.stringify(manifest));
  const { entry } = resolvePluginManifest(
    { pluginId: id, name: "Zbot", rootPath: data },
    { status: "ok", manifest },
  );
  const settings = createZbotAutomationManager({
    dataDir: root,
    inventoryWorkspacePath: root,
    agent: {} as never,
    pluginManagement: {
      listPlugins: async () => ({
        plugins: [
          {
            id,
            name: "Zbot",
            rootPath: data,
            dataPath: data,
            enabled: true,
            enabledSource: "user",
          },
        ],
      }),
    } as never,
  });
  const table = { rev: 1, plugins: [entry] };
  const writer = createGrantsStore(deps);
  let reader: ReturnType<typeof createGrantsStore> | undefined;
  try {
    await writer.ready;
    writer.reconcile(table);
    await writer.grant(id, ["sessions.write"]);
    expect(await settings.readGrantedZbotDirectory()).toBe(data);
    reader = createGrantsStore(deps);
    await reader.ready;
    reader.reconcile(table);
    expect(await coversPersistedGrant(filePath, entry, "sessions.write")).toBe(true);
    await writer.revoke(id);
    expect(reader.covers(id, "sessions.write")).toBe(true);
    expect(await coversPersistedGrant(filePath, entry, "sessions.write")).toBe(false);
    await expect(settings.setLimits({ daily: 30, minutes: 15 })).rejects.toMatchObject({
      code: "not-granted",
    });
  } finally {
    reader?.dispose();
    writer.dispose();
  }
});

it("跳过一次性计划保留历史；周期推进；重复回执不再推进或计数", async () => {
  const repo = new AutomationRepo(join(root, "tasks.sqlite"));
  const service = new AutomationService(repo);
  try {
    const now = Date.now();
    for (const recurring of [false, true]) {
      const plan = await service.create({
        workspacePath: root,
        targetTaskId: "sess_core",
        title: "汇总",
        prompt: "汇总待办",
        cronExpr: "* * * * *",
        recurring,
      });
      const due = plan.nextRunAt!;
      await repo.claimDue(due);
      const runId = plan.automationId + ":" + due;
      await repo.upsertRunClaimed({
        automationId: plan.automationId,
        runId,
        workspaceKey: plan.workspaceKey,
        scheduledAt: due,
        trigger: "schedule",
      });
      await repo.skipClaimedZbotRun(runId, "授权已撤销", due);
      const result = await service.get(plan.automationId);
      expect(result).toMatchObject({
        runCount: 0,
        enabled: recurring,
        lifecycleStatus: recurring ? "active" : "completed",
      });
      expect(await repo.getScheduledRunCount(plan.automationId)).toBe(0);
      if (recurring) expect(result?.nextRunAt).toBeGreaterThan(due);
      else expect(result?.nextRunAt).toBeUndefined();
      await repo.skipClaimedZbotRun(runId, "迟到的回执", due + 120000);
      expect(await service.get(plan.automationId)).toEqual(result);
      expect(await service.listRuns(plan.automationId)).toMatchObject([
        { runId, dispatchStatus: "skipped", error: "授权已撤销", sessionId: undefined },
      ]);
    }
    const manual = await service.create({
      workspacePath: root,
      targetTaskId: "sess_core",
      title: "立即运行",
      prompt: "查询",
      cronExpr: "0 12 * * *",
      recurring: true,
    });
    const claimed = await service.runNow(manual.automationId);
    await repo.skipClaimedZbotRun(claimed!.run.runId, "授权已撤销", now);
    expect(await service.get(manual.automationId)).toMatchObject({
      nextRunAt: manual.nextRunAt,
      runCount: 0,
    });
    expect((await service.runNow(manual.automationId))?.run.runId).not.toBe(claimed!.run.runId);
    expect(
      (await service.listRuns(manual.automationId)).filter((r) => r.runId === claimed!.run.runId),
    ).toMatchObject([{ trigger: "manual", dispatchStatus: "skipped" }]);
  } finally {
    repo.close();
  }
});

it("认领后暂停、跳过并恢复时，周期计划能再次被认领", async () => {
  const repo = new AutomationRepo(join(root, "pause.sqlite"));
  try {
    const due = Date.now();
    const plan = await repo.create(
      {
        workspacePath: root,
        targetTaskId: "core",
        title: "跟进",
        prompt: "核对",
        cronExpr: "*/15 * * * *",
        recurring: true,
      },
      { nextRunAt: due },
    );
    await repo.claimDue(due);
    const runId = plan.automationId + ":" + due;
    await repo.upsertRunClaimed({
      runId,
      automationId: plan.automationId,
      workspaceKey: plan.workspaceKey,
      scheduledAt: due,
      trigger: "schedule",
    });
    await repo.setEnabled(plan.automationId, false);
    await repo.skipClaimedZbotRun(runId, "暂停", due);
    const paused = await repo.get(plan.automationId);
    expect(paused?.enabled).toBe(false);
    expect(paused?.nextRunAt).toBeGreaterThan(due);
    await repo.setEnabled(plan.automationId, true);
    expect(await repo.claimDue(paused!.nextRunAt!)).toMatchObject([
      { automationId: plan.automationId },
    ]);
  } finally {
    repo.close();
  }
});

// OW-P064：用实际仓储超时重领，再交回旧运行的回执。
it("旧手动跳过回执不能释放后来一次认领", async () => {
  const repo = new AutomationRepo(join(root, "claims.sqlite"));
  try {
    const now = Date.now();
    const plan = await repo.create(
      {
        workspacePath: root,
        title: "跟进",
        prompt: "核对",
        cronExpr: "0 * * * *",
        recurring: true,
      },
      { nextRunAt: now + 3600000 },
    );
    const claim = (at: number) => repo.runNow(plan.automationId, { now: at });
    const old = (await claim(now))!.run;
    const second = (await claim(now + CLAIM_STALE_MS + 1))!.run;
    await repo.releaseManualClaim(plan.automationId, plan.workspaceKey, old.runId);
    await repo.skipClaimedZbotRun(old.runId, "迟到", now + CLAIM_STALE_MS + 2);
    expect(await claim(now + CLAIM_STALE_MS + 3)).toBeNull();
    await repo.skipClaimedZbotRun(second.runId, "暂停", now + CLAIM_STALE_MS + 4);
    expect(await claim(now + CLAIM_STALE_MS + 5)).not.toBeNull();
  } finally {
    repo.close();
  }
});

it("升级 v8 只修复受影响的计划，重复启动保留旧运行和其他表", async () => {
  const file = join(root, "upgrade.sqlite");
  const repo = new AutomationRepo(file);
  const params = {
    workspacePath: root,
    targetTaskId: "core",
    title: "旧计划",
    prompt: "核对",
    cronExpr: "*/15 * * * *",
    recurring: true,
  };
  const plan = await repo.create(params, { nextRunAt: Date.now() });
  const manual = await repo.runNow(plan.automationId, { now: Date.now() });
  const untouched = await repo.create({ ...params, title: "其他项目" }, { nextRunAt: null });
  repo.close();
  const db = new DatabaseSync(file);
  try {
    db.exec("ALTER TABLE automations DROP COLUMN manual_claim_run_id");
    db.prepare("DELETE FROM tasks_schema_migration WHERE id=?").run(
      "0009_automation_manual_claim_owner",
    );
    db.prepare(
      "INSERT INTO zbot_plan_owners(plan,bot,session,original_bot,original_session) VALUES(?,'core','core','old','old-session')",
    ).run(plan.automationId);
    db.prepare(
      "UPDATE automations SET model_selection=NULL,next_run_at=NULL WHERE automation_id=?",
    ).run(plan.automationId);
    db.prepare(
      "INSERT INTO automation_runs(run_id,automation_id,workspace_key,trigger,dispatch_status,created_at,updated_at) VALUES('old-skip',?,?,'schedule','skipped',1,1)",
    ).run(plan.automationId, root);
    const hashes = () =>
      Object.fromEntries(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('automations','tasks_schema_migration') ORDER BY name",
          )
          .all()
          .map(({ name }) => {
            const rows = db
              .prepare('SELECT * FROM "' + String(name).replaceAll('"', '""') + '"')
              .all();
            return [name, createHash("sha256").update(JSON.stringify(rows)).digest("hex")];
          }),
      );
    const before = hashes();
    await runTasksDatabaseMigrations(db, file);
    const repaired = db
      .prepare("SELECT * FROM automations WHERE automation_id=?")
      .get(plan.automationId)!;
    expect(repaired).toMatchObject({
      model_selection: "null",
      manual_claim_run_id: manual!.run.runId,
    });
    expect(repaired.next_run_at).toBeGreaterThan(Date.now());
    expect(
      db
        .prepare("SELECT next_run_at FROM automations WHERE automation_id=?")
        .get(untouched.automationId)?.next_run_at,
    ).toBeNull();
    await runTasksDatabaseMigrations(db, file);
    expect(
      db.prepare("SELECT * FROM automations WHERE automation_id=?").get(plan.automationId),
    ).toEqual(repaired);
    expect(hashes()).toEqual(before);
  } finally {
    db.close();
  }
});

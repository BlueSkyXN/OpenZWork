import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolvePluginManifest } from "@zcode/shared/extension-host";
import {
  createGrantsStore,
  coversPersistedGrant,
} from "../../../../../packages/services/src/extensions/grantsStore.js";
import { checkZbotScheduleAccess } from "../../../../../packages/services/src/extensions/zbot-schedule-openzwork.js";
import { AutomationRepo } from "../../../../../packages/services/src/session/automationRepo.js";
import { AutomationService } from "../../../../../packages/services/src/session/automationService.js";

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
  const { entry } = resolvePluginManifest(
    { pluginId: id, name: "Zbot", rootPath: data },
    {
      status: "ok",
      manifest: {
        name: "zbot",
        version: "1.0.0",
        extension: {
          main: "./dist/extension.js",
          engines: { zcode: "^1.6.0" },
          grants: ["sessions.write"],
          protocols: { sessions: 1 },
        },
      },
    },
  );
  const table = { rev: 1, plugins: [entry] };
  const writer = createGrantsStore(deps);
  let reader: ReturnType<typeof createGrantsStore> | undefined;
  try {
    await writer.ready;
    writer.reconcile(table);
    await writer.grant(id, ["sessions.write"]);
    reader = createGrantsStore(deps);
    await reader.ready;
    reader.reconcile(table);
    expect(await coversPersistedGrant(filePath, entry, "sessions.write")).toBe(true);
    await writer.revoke(id);
    expect(reader.covers(id, "sessions.write")).toBe(true);
    expect(await coversPersistedGrant(filePath, entry, "sessions.write")).toBe(false);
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

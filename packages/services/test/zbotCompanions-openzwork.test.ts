import { readFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ZbotRunBudget } from "../src/extensions/node.js";
import { fixture } from "./fixtures/zbotCompanions-openzwork.js";

it("定时暂停保留归属，删除后不能启用；重新指定承接者只改变将来的目标", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  const [who] = (await f.create("写作")).bots;
  const other = (await f.create("项目资料")).bots[1]!;
  const bound = {
    workspacePath: who!.workspace,
    targetTaskId: who!.session,
    title: "跟进",
    prompt: "检查",
    cronExpr: "0 * * * *",
    recurring: true,
  };
  const p = await f.repo.create(bound, { nextRunAt: Date.now() + 3600000 });
  expect((await f.manager.projection([])).plans).toMatchObject([
    { id: p.automationId, managedByRoster: true },
  ]);
  await f.repo.ensureRunClaimed({
    runId: "first",
    automationId: p.automationId,
    workspaceKey: who!.workspace,
    trigger: "schedule",
    scheduledAt: Date.now(),
  });
  await f.repo.markRunOutcome("first", "succeeded");
  await f.manager.manage({ kind: "experiment", enabled: false });
  expect(await f.repo.get(p.automationId)).toMatchObject({
    enabled: false,
    targetTaskId: who!.session,
  });
  await f.manager.manage({ kind: "experiment", enabled: true });
  expect((await f.repo.get(p.automationId))?.enabled).toBe(true);
  const paused = (await f.manager.manage({ kind: "pause", id: who!.id, revision: who!.revision }))
    .bots[0]!;
  expect((await f.manager.manage()).plans[0]?.ownerId).toBe(who!.id);
  const removed = await f.manager.manage({
    kind: "remove",
    id: paused.id,
    revision: paused.revision,
  });
  expect(removed.plans[0]).toMatchObject({
    ownerId: null,
    enabled: false,
    originalSession: who!.session,
  });
  expect(f.tasks.archiveTask).toHaveBeenCalledWith({
    workspacePath: who!.workspace,
    taskId: who!.session,
  });
  await expect(f.repo.setEnabled(p.automationId, true)).rejects.toThrow("承接者");
  await f.manager.manage({ kind: "reassign", plan: p.automationId, to: other.id });
  expect(await f.repo.get(p.automationId)).toMatchObject({
    enabled: false,
    targetTaskId: other.session,
    workspacePath: other.workspace,
  });
  await f.manager.manage({ kind: "plan", plan: p.automationId, enabled: true });
  await expect(
    f.repo.getModelSelectionForDispatch(p.automationId, other.workspace),
  ).resolves.toBeUndefined();
  const reopened = await f.repo.zbotRoster();
  expect(reopened.recentRuns()[0]).toMatchObject({
    bot: who!.id,
    session: who!.session,
    name: "写作",
  });
  expect(await readFile(join(who!.workspace, "profile.json"), "utf8")).toContain("写作");
});
it("核心定时转交在发送前共计两轮，同一目标命令重试复用，手动立即运行不占额度", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  const [bot] = (await f.create("写作")).bots;
  const workspacePath = join(f.base, "workspace");
  const p = await f.repo.create(
    {
      workspacePath,
      targetTaskId: f.brain,
      title: "每小时",
      prompt: "核对",
      cronExpr: "0 * * * *",
      recurring: true,
    },
    { nextRunAt: Date.now() + 3600000 },
  );
  const budget = new ZbotRunBudget(f.budgetFile);
  await budget.update({ daily: 2, minutes: 15 });
  await f.repo.ensureRunClaimed({
    runId: "r",
    automationId: p.automationId,
    workspaceKey: workspacePath,
    trigger: "schedule",
    scheduledAt: Date.now(),
  });
  await budget.reserve("schedule/r", "schedule", p.title, p.automationId);
  const binding = { workspacePath, callerSessionId: f.brain, automationRunId: "r" };
  const target = { sessionId: bot!.session };
  await f.manager.reserveHandoff(binding as never, target, "work");
  await f.manager.reserveHandoff(binding as never, target, "work");
  expect((await budget.snapshot()).count).toBe(2);
  await expect(f.manager.reserveHandoff(binding as never, target, "second")).rejects.toThrow(
    "上限",
  );
  await f.repo.ensureRunClaimed({
    runId: "manual",
    automationId: p.automationId,
    workspaceKey: workspacePath,
    trigger: "manual",
    scheduledAt: null,
  });
  expect(
    await f.manager.reserveHandoff(
      { ...binding, automationRunId: "manual" } as never,
      target,
      "manual-work",
    ),
  ).toBeUndefined();
});
it("名册满时不创建独立项目和目录", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  for (let i = 0; i < 10; i++) await f.create("助理" + i);
  const projects = await f.projects.readProjects({ hostId: "local" });
  const id = randomUUID();
  await expect(
    f.manager.manage({
      kind: "create",
      id,
      form: { name: "第十一位", role: "", model: "", mode: "build", projectId: null, bindings: [] },
    }),
  ).rejects.toThrow("10");
  expect(await f.projects.readProjects({ hostId: "local" })).toEqual(projects);
  await expect(readFile(join(f.base, "bots", id))).rejects.toMatchObject({ code: "ENOENT" });
});

it("编辑后的岗位决定已有计划的模型、模式和附加目录，已认领的快照也取当前配置", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  const [bot] = (await f.create("资料")).bots;
  const target = { workspacePath: bot!.workspace, targetTaskId: bot!.session };
  const plan = await f.repo.create(
    {
      ...target,
      title: "检查",
      prompt: "核对",
      cronExpr: "0 * * * *",
      mode: "build",
      recurring: true,
    },
    { nextRunAt: Date.now() + 3600000 },
  );
  await f.manager.manage({
    kind: "edit",
    id: bot!.id,
    revision: bot!.revision,
    form: {
      name: "资料",
      role: "核对目录",
      mode: "guarded",
      model: "local/selected",
      projectId: null,
      bindings: [{ access: "read", path: f.project }],
    },
  });
  const bindings = [await realpath(f.project)];
  expect(await f.repo.get(plan.automationId)).toMatchObject({
    mode: "guarded",
    additionalDirectories: bindings,
  });
  expect(
    await f.repo.getModelSelectionForDispatch(plan.automationId, bot!.workspace),
  ).toMatchObject({ modelId: "selected" });
  await f.repo.update(plan.automationId, { mode: "build" });
  const config = await f.manager.withScheduleConfig(target, async (current) => current);
  expect(config).toMatchObject({
    mode: "guarded",
    modelSelection: { modelId: "selected" },
    additionalDirectories: bindings,
  });
});

it("独立项目改名和软删除保留历史路径，复用项目中的其他任务仍可访问", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });
  const bot = (await f.create("独立")).bots[0]!;
  const project = (await f.projects.readProjects()).find((p) => p.name === "独立")!;
  const renamed = (
    await f.manager.manage({
      kind: "edit",
      id: bot.id,
      revision: bot.revision,
      form: {
        name: "独立新名",
        role: bot.role,
        model: bot.model,
        mode: bot.mode,
        projectId: null,
        bindings: [],
      },
    })
  ).bots[0]!;
  expect((await f.projects.readProjects()).find((p) => p.id === project.id)?.name).toBe("独立新名");
  await f.manager.manage({ kind: "remove", id: renamed.id, revision: renamed.revision });
  expect(
    (await f.projects.readProjects({ includeDeleted: true })).find((p) => p.id === project.id)
      ?.deleted,
  ).toBe(true);
  expect(
    (
      await f.projects.resolveSessionDirectories({
        taskId: bot.session,
        workspacePath: bot.workspace,
      })
    ).workspacePath,
  ).toBe(bot.workspace);
  const peer = (await f.create("已共用")).bots[0]!;
  const shared = (await f.projects.readProjects()).find((p) => p.name === "已共用")!;
  (await f.projectIndex.getProjectRepository()).reserveCreatedTask({
    task: { workspacePath: peer.workspace, taskId: "sess_ordinary" },
    projectId: shared.id,
    creationCommand: { clientId: "desktop", commandId: "ordinary" },
  });
  await f.manager.manage({ kind: "remove", id: peer.id, revision: peer.revision });
  expect((await f.projects.readProjects()).find((p) => p.id === shared.id)?.deleted).toBe(false);
  expect(
    (
      await f.projects.resolveSessionDirectories({
        taskId: "sess_ordinary",
        workspacePath: peer.workspace,
      })
    ).workspacePath,
  ).toBe(peer.workspace);
});

it("首次启用时资料目录尚未创建，仍能列出真实项目", async () => {
  const f = await fixture();
  await rm(f.base, { recursive: true });
  const settings = await f.manager.manage({ kind: "experiment", enabled: true });
  expect(settings.projects.map((p) => p.id)).toEqual([f.projectId]);
});

it("会话已在侧栏删除或创建中途停在 creating 时，移除小 bot 仍释放名额并清理专属项目与数据", async () => {
  const f = await fixture();
  await f.manager.manage({ kind: "experiment", enabled: true });

  // 1. 会话已在侧栏删除（tasks.deleted=1），勾选同时删除数据时仍收敛到 removed 并删除本体区。
  const created = (await f.create("侧栏已删")).bots[0]!;
  const sidebarProject = (await f.projects.readProjects()).find((p) => p.name === "侧栏已删")!;
  await f.projectIndex.applyCliDeletion({
    workspacePath: created.workspace,
    taskId: created.session,
  });
  await expect(
    f.projectIndex.updateTaskState({
      workspacePath: created.workspace,
      taskId: created.session,
      patch: { archived: true },
    }),
  ).rejects.toThrow("task index 中不存在 task");
  const afterSidebarDelete = await f.manager.manage({
    kind: "remove",
    id: created.id,
    revision: created.revision,
    eraseName: created.name,
  });
  expect(afterSidebarDelete.bots.some((b) => b.id === created.id)).toBe(false);
  expect(
    (await f.projects.readProjects({ includeDeleted: true })).find(
      (p) => p.id === sidebarProject.id,
    )?.deleted,
  ).toBe(true);
  await expect(readFile(join(created.workspace, "profile.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  // 2. 创建中途失败停在 creating（tasks 表无记录，rows.length === 0）：编辑被拒绝，移除清理专属项目与资料并释放名额。
  f.failNextCreate();
  const stuckId = randomUUID();
  await expect(
    f.manager.manage({
      kind: "create",
      id: stuckId,
      form: {
        name: "半途失败",
        projectId: null,
        bindings: [],
        model: "",
        mode: "build",
        role: "测试",
      },
    }),
  ).rejects.toThrow("createSession interrupted");
  const stuck = (await f.manager.manage()).bots.find((b) => b.id === stuckId)!;
  expect(stuck.state).toBe("creating");
  const stuckProject = (await f.projects.readProjects()).find((p) => p.name === "半途失败")!;
  await expect(
    f.manager.manage({
      kind: "edit",
      id: stuck.id,
      revision: stuck.revision,
      form: {
        name: "改名",
        projectId: null,
        bindings: [],
        model: "local/selected",
        mode: "guarded",
        role: "测试",
      },
    }),
  ).rejects.toThrow("已变化");
  expect(f.tasks.resumeTask).not.toHaveBeenCalled();

  const afterStuckRemove = await f.manager.manage({
    kind: "remove",
    id: stuck.id,
    revision: stuck.revision,
    eraseName: "半途失败",
  });
  expect(afterStuckRemove.bots.some((b) => b.id === stuckId)).toBe(false);
  expect(
    (await f.projects.readProjects({ includeDeleted: true })).find((p) => p.id === stuckProject.id)
      ?.deleted,
  ).toBe(true);
  await expect(readFile(join(f.base, "bots", stuckId))).rejects.toMatchObject({ code: "ENOENT" });

  // 3. 真实存储异常不被误吞，修复后重试仍可移除。
  const normal = (await f.create("正常助理")).bots[0]!;
  f.tasks.archiveTask.mockRejectedValueOnce(new Error("SQLITE_IOERR"));
  await expect(
    f.manager.manage({ kind: "remove", id: normal.id, revision: normal.revision }),
  ).rejects.toThrow("SQLITE_IOERR");
  const retried = (await f.manager.manage()).bots.find((b) => b.id === normal.id)!;
  await f.manager.manage({ kind: "remove", id: normal.id, revision: retried.revision });
  expect((await f.manager.manage()).bots).toHaveLength(0);

  // 4. 专属侧栏项目已被软删并物理清理（projects 表无该行）时，改名与勾选同时删除数据仍正常收敛并清理本体目录。
  const purgedBot = (await f.create("待清理项目")).bots[0]!;
  const purgedProject = (await f.projects.readProjects()).find((p) => p.name === "待清理项目")!;
  const repo = await f.projectIndex.getProjectRepository();
  repo.purgeTasks([{ workspacePath: purgedBot.workspace, taskId: purgedBot.session }]);
  await f.projects.deleteProject(purgedProject.id);
  expect(repo.purgeProjectIfUnreferenced(purgedProject.id)).toBe(true);
  expect(
    (await f.projects.readProjects({ includeDeleted: true })).find(
      (p) => p.id === purgedProject.id,
    ),
  ).toBeUndefined();
  const renamedPurged = (
    await f.manager.manage({
      kind: "edit",
      id: purgedBot.id,
      revision: purgedBot.revision,
      form: {
        name: "项目已清仍可改名",
        projectId: null,
        bindings: [],
        model: purgedBot.model,
        mode: purgedBot.mode,
        role: purgedBot.role,
      },
    })
  ).bots.find((b) => b.id === purgedBot.id)!;
  expect(renamedPurged.name).toBe("项目已清仍可改名");
  const afterPurgedRemove = await f.manager.manage({
    kind: "remove",
    id: renamedPurged.id,
    revision: renamedPurged.revision,
    eraseName: "项目已清仍可改名",
  });
  expect(afterPurgedRemove.bots.some((b) => b.id === purgedBot.id)).toBe(false);
  await expect(readFile(join(f.base, "bots", purgedBot.id))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

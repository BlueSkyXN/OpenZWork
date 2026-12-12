// OZ-F015：两个本机 Host 使用同一名册和额度，计划与跳过历史由真实自动化仓库结算。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutomationRepo, CLAIM_STALE_MS } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { ZCodeV4CommandRejectedError } from "../src/zcode-agent/zcodeV4HostCommand.js";
import { createZbotSchedulePort } from "../src/zbot-openzwork/schedules.js";
import { ZbotStore } from "../src/zbot-openzwork/index.js";

let root: string;
let first: ZbotStore;
let second: ZbotStore;
let repo: AutomationRepo;
let enabled: boolean;
const minute = 60_000;
const base = new Date(2026, 0, 6, 12).getTime();
let now: number;
const target = {
  workspacePath: "/assistant",
  targetTaskId: "task",
  workspaceIdentity: "host-space",
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zbot-schedules-"));
  first = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
  second = await ZbotStore.open(join(root, "zbot.sqlite"), join(root, "backup"));
  first.saveCore({ workspacePath: target.workspacePath, projectId: "p", now: base });
  first.adoptSession(
    "core",
    { ...target, sessionId: target.targetTaskId, sourceServerId: "local" },
    base,
  );
  repo = new AutomationRepo(join(root, "tasks.sqlite"));
  enabled = true;
  now = base;
});
afterEach(async () => {
  repo.close();
  second.close();
  first.close();
  await rm(root, { recursive: true, force: true });
});
function port(store = first, source = "local") {
  return createZbotSchedulePort({
    storeIfPresent: async () => store,
    source: () => source,
    enabled: async () => enabled,
    changed() {},
    now: () => now,
  });
}
function run(slot: number, automationId = "a") {
  return {
    automationId,
    runId: automationId + ":" + slot,
    scheduledAt: slot,
    trigger: "schedule" as const,
    title: "计划 " + automationId,
  };
}

it("准备阶段免计；身份和来源一致才绑定；停用与解除绑定在最终提交前生效", async () => {
  expect(await port().prepare({ ...target, workspaceIdentity: "remote-space" })).toBeUndefined();
  expect(await port(first, "another-host").prepare(target)).toBeUndefined();
  expect(await port().prepare({ ...target, targetTaskId: "ordinary" })).toBeUndefined();
  const prepared = (await port().prepare({ ...target, workspaceIdentity: " host-space " }))!;
  const send = vi.fn(async () => {});
  await prepared.checkEnabled(run(base));
  expect(first.automatic.usage(now).used).toBe(0);
  enabled = false;
  await expect(prepared.submit(run(base), send)).rejects.toMatchObject({ reason: "disabled" });
  expect(first.automatic.usage(now)).toMatchObject({ used: 0, skipped: [{ reason: "disabled" }] });
  enabled = true;
  first.releaseSession("core", target.targetTaskId, now);
  await expect(prepared.submit(run(base + minute), send)).rejects.toMatchObject({
    reason: "unbound",
  });
  expect(send).not.toHaveBeenCalled();
});

it("汇报和定时竞争同一额度，同一 ID 跨窗口重试只计一次，手动运行在额度满时仍可执行", async () => {
  first.automatic.configure({ dailyLimit: 1 }, now);
  const prepared = (await port().prepare(target))!;
  const other = (await port(second).prepare(target))!;
  const send = vi.fn(async () => {});
  await Promise.all([prepared.submit(run(base), send), other.submit(run(base), send)]);
  const d = first.insertDelegation({
    assistantId: "core",
    target: { workspacePath: "/p", sourceServerId: "local", sessionId: "t" },
    commandId: "d",
    kind: "send",
    title: "项目汇报",
    createdAt: now,
  });
  first.updateDelegation(d.id, { status: "needs_attention" }, now);
  const batch = second.automatic.claim(now);
  if (!batch || batch === "skipped") throw new Error("missing report");
  expect(second.automatic.beginSubmission(batch, now)).toBe(false);
  await expect(other.submit(run(base, "b"), send)).rejects.toMatchObject({ reason: "limit" });
  const manual = { ...run(base), trigger: "manual" as const, scheduledAt: null };
  await other.submit(manual, send);
  expect(second.automatic.usage(now)).toMatchObject({
    used: 1,
    skipped: [{ label: "计划 b" }, { label: "项目汇报" }],
  });
  enabled = false;
  await expect(other.submit(manual, send)).rejects.toMatchObject({ reason: "disabled" });
  expect(send).toHaveBeenCalledTimes(3);
});

it("按预定时刻判断最短间隔，未知重试不改变扣费日，明确拒绝只退回自己的一次尝试", async () => {
  const schedule = (await port().prepare(target))!;
  const rejected = new ZCodeV4CommandRejectedError(
    "sendText",
    { status: "rejected" } as ConstructorParameters<typeof ZCodeV4CommandRejectedError>[1],
    "test",
  );
  const reject = () => Promise.reject(rejected);
  await expect(schedule.submit(run(base), reject)).rejects.toBe(rejected);
  expect(first.automatic.usage(now).used).toBe(0);
  await expect(
    schedule.submit(run(base), () => Promise.reject(new Error("lost ACK"))),
  ).rejects.toThrow("lost ACK");
  now += 15 * minute + 5000;
  await expect(schedule.submit(run(base), reject)).rejects.toBe(rejected);
  expect(first.automatic.usage(now).used).toBe(1);
  const ok = vi.fn(async () => {});
  await expect(schedule.submit(run(base + 14 * minute), ok)).rejects.toMatchObject({
    reason: "interval",
  });
  await schedule.submit(run(base + 15 * minute), ok);
  expect(first.automatic.usage(now).used).toBe(2);
  now += 86_400_000;
  await schedule.submit(run(base + 15 * minute), ok);
  expect(first.automatic.usage(now).used).toBe(0);
});

it("创建和修改使用实际归一化规则，工作日、指定小时与普通项目各自保留", async () => {
  const service = new AutomationService(repo, undefined, port().adjustSchedule);
  const input = {
    ...target,
    recurring: true,
    title: "工作日",
    prompt: "记录进展",
    cronExpr: "*/2 9-10 * * 1-5",
  };
  const created = await service.create(input);
  // 09:48 与 10:00 相隔 12 分钟，跨小时也要满足 15 分钟间隔。
  expect(created.cronExpr).toBe("0,16,32 9,10 * * 1-5");
  expect(created.nextRunAt).toBeGreaterThan(Date.now() - minute);
  const adjusted = await service.update(created.automationId, { cronExpr: "*/3 * * * *" }, target);
  expect(adjusted?.scheduleRule).toMatchObject({ unit: "minute", interval: 15 });
  const ordinary = await service.create({ ...input, targetTaskId: "ordinary" });
  expect(ordinary.cronExpr).toBe(input.cronExpr);
  const once = await service.create({ ...input, recurring: false, relativeDelayMinutes: 2 });
  expect(once.nextRunAt! - Date.now()).toBeGreaterThan(14 * minute);
  expect(() => first.automatic.configure({ minimumIntervalMinutes: 201 }, now)).toThrow();
});

it("跳过周期计划推进下次，一次性结束，两者均保留运行历史且不计已运行次数", async () => {
  for (const recurring of [true, false]) {
    const created = await repo.create(
      { workspacePath: root, title: "核对", prompt: "跟进", cronExpr: "0 * * * *", recurring },
      { nextRunAt: base },
    );
    expect(await repo.claimDue(base)).toContainEqual(
      expect.objectContaining({ automationId: created.automationId }),
    );
    const id = run(base, created.automationId).runId;
    await repo.upsertRunClaimed({
      runId: id,
      automationId: created.automationId,
      workspaceKey: created.workspaceKey,
      scheduledAt: base,
      trigger: "schedule",
    });
    await repo.skipClaimedZbotRun(id, "zbot.schedule.limit", base);
    await repo.skipClaimedZbotRun(id, "late", base + 1);
    expect(await repo.getRun(id)).toMatchObject({
      dispatchStatus: "skipped",
      error: "zbot.schedule.limit",
    });
    const next = await repo.get(created.automationId);
    expect(next?.runCount).toBe(0);
    if (recurring) expect(next?.nextRunAt).toBeGreaterThan(base);
    else expect(next).toMatchObject({ lifecycleStatus: "completed", enabled: false });
  }
});

it("OW-P064 同一计划在旧手动认领超时后重新认领，迟到的跳过保留新 owner", async () => {
  const created = await repo.create(
    { workspacePath: root, title: "核对", prompt: "跟进", cronExpr: "0 * * * *", recurring: true },
    { nextRunAt: base + 86_400_000 },
  );
  const old = (await repo.runNow(created.automationId, { now: base }))!.run;
  const later = base + CLAIM_STALE_MS + 1;
  const replacement = (await repo.runNow(created.automationId, { now: later }))!.run;
  await repo.skipClaimedZbotRun(old.runId, "zbot.schedule.disabled", later);
  expect(await repo.runNow(created.automationId, { now: later + 1 })).toBeNull();
  await repo.skipClaimedZbotRun(replacement.runId, "zbot.schedule.disabled", later + 2);
  expect(await repo.runNow(created.automationId, { now: later + 3 })).not.toBeNull();
});

it("显式清除规则仍按助理最短间隔校验，普通项目可清除", async () => {
  first.automatic.configure({ minimumIntervalMinutes: 60 }, now);
  const service = new AutomationService(repo, undefined, port().adjustSchedule);
  const input = {
    ...target,
    title: "计划",
    prompt: "核对",
    cronExpr: "* * * * *",
    recurring: true,
  };
  const a = await service.create(input);
  expect(
    (await service.update(a.automationId, { scheduleRule: null }, target))?.scheduleRule?.interval,
  ).toBe(60);
  enabled = false;
  await expect(
    service.update(a.automationId, { scheduleRule: null }, target),
  ).rejects.toMatchObject({ reason: "disabled" });
  const b = await service.create({
    ...input,
    targetTaskId: "ordinary",
    scheduleRule: a.scheduleRule,
  });
  expect(
    (await service.update(b.automationId, { scheduleRule: null }, target))?.scheduleRule,
  ).toBeUndefined();
});

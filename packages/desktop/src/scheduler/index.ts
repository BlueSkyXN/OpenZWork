// 常驻 cron scheduler 进程：由 desktop main 通过 electronUtilityProcess.fork 拉起。
// 职责（tasks-index 属主方案）：
//   - 轮询 tasks-index 的 automations，事务认领到期任务（AutomationRepo.claimDue：BEGIN IMMEDIATE + running 0→1）
//   - 轮询 automation_runs 里的 manual run，手动触发累计 run_count，但不推进 next_run_at / max_runs / lifecycle
//   - 维护派发状态机：misfire 跳过、single-flight 认领、成功结算、失败退避重试
//   - 把到期任务的派发请求发回 main（main 再翻译成 CronRun 转给 workspace host 执行 createTask+sendPrompt）
//   - 收到 main 回报后结算 automation + automation_runs
// 本进程只读写 tasks-index，不碰 UI / agent runtime；createTask 由 host 域执行。
import {
  AutomationRepo,
  type ClaimedScheduledAutomation, // OW-P073
  computeAutomationNextRunAt,
  isOneShotAutomation,
} from "@zcode/services/node";
import {
  parseAutomationRunId, // OW-P073
  resolveWorkspaceKey,
  type ZCodeAutomation,
  type ZCodeAutomationTrigger,
  type ZCodeAutomationRun,
} from "@zcode/shared";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "./schedulerProtocol.js";
import { settleManualClaimForDispatchResult } from "./manualClaimRelease.js";

/** 轮询间隔：cron 最小粒度是分钟，20s 轮询足以按时命中且开销低。 */
const POLL_INTERVAL_MS = 20_000;
/**
 * misfire 宽限：next_run_at 早于 now 超过该值，视为「关机/休眠/退出期间错过的窗口」→ 记 skipped 不补跑。
 * 取值需明显大于一次正常轮询延迟（避免把正常到点误判成 misfire），又能覆盖短暂卡顿。
 */
const MISFIRE_GRACE_MS = 5 * 60_000;

const { parentPort } = process;

type DispatchResult = Extract<MainToSchedulerMessage, { type: "cron-dispatch-result" }>;

type InFlight = {
  automationId: string;
  workspaceKey?: string;
  trigger: ZCodeAutomationTrigger;
  receipt?: { msg: DispatchResult; at: number; retries: number; retryAt: number };
};

const repo = new AutomationRepo();
/** runId → 在途派发上下文；等 main 回报后结算。scheduler 重启丢失时靠 claimDue 的僵尸回收兜底。 */
const inFlight = new Map<string, InFlight>();

let ticking = false;
let tickRequested = false;
let schedulerReady = false;
let disposed = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;

function log(level: "info" | "warn" | "error", message: string): void {
  const msg: SchedulerToMainMessage = { type: "scheduler-log", level, message };
  parentPort?.postMessage(msg);
  // 兜底：parentPort 不可用（非 utilityProcess 调试运行）时仍留痕。
  if (!parentPort) {
    // eslint-disable-next-line no-console -- scheduler 调试兜底
    console[level === "error" ? "error" : "log"](`[scheduler] ${message}`);
  }
}

async function tick(): Promise<void> {
  if (disposed || !schedulerReady || ticking) return;
  ticking = true;
  try {
    do {
      tickRequested = false;
      try {
        await settlePendingReceipts();
        if (disposed) return;
        const now = Date.now();
        const claimed = await repo.claimDue(now, inFlight.keys()); // OW-P073：含休眠恢复后的首次轮询。
        for (const automation of claimed) {
          // OW-P080：一项历史写入失败不能把同批尚未派发的任务一起留在锁里。
          try {
            await handleClaimed(automation, now);
          } catch (error) {
            const runId = automation.scheduledRunId;
            log("error", `prepare scheduled run failed runId=${runId}: ${error instanceof Error ? error.message : String(error)}`);
            if (!inFlight.has(runId))
              await repo.releaseClaim(automation.automationId, runId).catch((releaseError) =>
                log("error", `release scheduled claim failed runId=${runId}: ${String(releaseError)}`),
              );
          }
        }
        const manualRuns = await repo.claimManualRuns(now, inFlight.keys());
        for (const manualRun of manualRuns) {
          await handleClaimedManual(manualRun.automation, manualRun.run);
        }
      } catch (error) {
        log("error", `tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // manual run 的唤醒可能与当前 tick 重叠；因 ticking=true 直接丢弃会让
      // 用户仍需等待下一轮 20 秒轮询。记录 pending，并在本轮完成后立即补跑。
    } while (tickRequested && !disposed);
  } finally {
    ticking = false;
    if (disposed) await finishDispose();
  }
}

function requestTick(): void {
  if (disposed) return;
  if (!schedulerReady || ticking) {
    tickRequested = true;
    return;
  }
  void tick();
}

async function handleClaimed(automation: ClaimedScheduledAutomation, now: number): Promise<void> {
  const { scheduledAt, scheduledRunId: runId } = automation; // OW-P073：使用任务库认领时固定的 ID。
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: automation.workspacePath,
    workspaceIdentity: automation.workspaceIdentity,
  });
  const isRetry = automation.dispatchAttempts > 0;

  // misfire：首轮（非重试）且计划触发时间已远早于 now → 认定错过窗口，跳过不补跑。
  const missed =
    !isRetry && automation.nextRunAt != null && automation.nextRunAt <= now - MISFIRE_GRACE_MS;
  if (missed) {
    // 纯一次性任务（如 delayMinutes 落成的 minute scheduleRule）错过窗口后，
    // 通用重算会给出 anchorAt + k*interval 的下一周期，让“只跑一次”的提醒在后续周期
    // 继续执行。一次性语义是确定的目标时刻，错过即终态，不得再排程新的执行承诺。
    const finalize = isOneShotAutomation(automation);
    const nextRunAt = finalize ? null : computeAutomationNextRunAt(automation, now);
    await repo.skipAndReschedule({
      automationId: automation.automationId,
      runId,
      workspaceKey,
      scheduledAt,
      reason: "computer_asleep_or_app_not_running",
      nextRunAt,
      finalize,
    });
    log(
      "info",
      `skip missed window automation=${automation.automationId} scheduledAt=${scheduledAt}${finalize ? " finalized=one-shot" : ""}`,
    );
    return;
  }

  // 正常派发：先落/更新 run 台账（claimed），再把请求发回 main。
  const admitted = await repo.upsertRunClaimed({
    runId,
    automationId: automation.automationId,
    workspaceKey,
    scheduledAt,
    trigger: "schedule",
    // 原意图在 dispatch request 中传递，首次有效选择由目标 Host 固定；此处不提前冻结。
  });
  if (!admitted) return; // OW-P073：同一槽位已有终态历史。
  const run = await repo.getRun(runId);
  inFlight.set(runId, {
    automationId: automation.automationId,
    workspaceKey,
    trigger: "schedule",
  });
  try {
    postDispatchRequest(automation, runId, run?.modelSelection);
  } catch (error) {
    receiveResult({ type: "cron-dispatch-result", runId, ok: false, failureKind: "transient", error: String(error) });
  }
}

function postDispatchRequest(
  automation: ZCodeAutomation,
  runId: string,
  fixedSelection?: ZCodeAutomationRun["modelSelection"],
): void {
  const request: SchedulerToMainMessage = {
    type: "cron-dispatch-request",
    automationId: automation.automationId,
    runId,
    prompt: automation.prompt,
    ...(automation.targetTaskId ? { targetTaskId: automation.targetTaskId } : {}),
    ...((fixedSelection ?? automation.modelSelection)
      ? { modelSelection: fixedSelection ?? automation.modelSelection }
      : {}),
    ...(automation.mode ? { mode: automation.mode } : {}),
    workspacePath: automation.workspacePath,
    projectId: automation.projectId,
    hostId: automation.hostId,
    additionalDirectories: automation.additionalDirectories,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
  };
  parentPort?.postMessage(request);
}

async function handleClaimedManual(
  automation: ZCodeAutomation,
  run: ZCodeAutomationRun,
): Promise<void> {
  inFlight.set(run.runId, {
    automationId: automation.automationId,
    workspaceKey: resolveWorkspaceKey({
      workspacePath: automation.workspacePath,
      workspaceIdentity: automation.workspaceIdentity,
    }),
    trigger: "manual",
  });
  try {
    postDispatchRequest(automation, run.runId, run.modelSelection);
  } catch (error) {
    receiveResult({ type: "cron-dispatch-result", runId: run.runId, ok: false, failureKind: "transient", error: String(error) });
  }
}

// OW-P073：回执到达与写入任务库是两个时刻。写入失败时保留原结果，下轮仅重试结算。
function receiveResult(msg: DispatchResult): void {
  const context: InFlight | null = inFlight.get(msg.runId) ?? parseAutomationRunId(msg.runId);
  if (!context || context.receipt) return;
  context.receipt = { msg, at: Date.now(), retries: 0, retryAt: 0 };
  inFlight.set(msg.runId, context);
  requestTick();
}

async function settlePendingReceipts(): Promise<void> {
  for (const [runId, context] of inFlight) {
    if (!context.receipt || (!disposed && context.receipt.retryAt > Date.now())) continue;
    try {
      await settleDispatchResult(context, context.receipt.msg, context.receipt.at);
      inFlight.delete(runId);
    } catch (error) {
      // OW-P073：回执是避免重发的依据。限制故障重试频率，不丢弃尚未写入的结果。
      const delay = Math.min(POLL_INTERVAL_MS * 2 ** context.receipt.retries++, 5 * 60_000);
      context.receipt.retryAt = Date.now() + delay;
      log("error", `settle dispatch result failed runId=${runId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function settleDispatchResult(
  { automationId, workspaceKey, trigger }: InFlight, msg: DispatchResult, now: number,
): Promise<void> {
  const settleManualClaim = async (ok: boolean): Promise<void> => {
    await settleManualClaimForDispatchResult({
      repo,
      automationId,
      runId: msg.runId,
      workspaceKey,
      ok,
      logError: (message) => log("error", message),
    });
  };

  if (msg.failureKind === "skipped") {
    await repo.skipClaimedZbotRun(msg.runId, msg.error ?? "zbot.schedule.unbound", now); // OpenZWork(OZ-F015)
    return;
  }
  if (trigger === "schedule") {
    // OW-P073：运行历史和计划计数由同一 SQLite 事务按 runId 结算。
    await repo.settleScheduledRun(
      msg.runId,
      msg.ok
        ? { ok: true, sessionId: msg.sessionId ?? null, at: now }
        : { ok: false, kind: msg.failureKind ?? "transient", error: msg.error ?? "dispatch failed", at: now },
    );
    return;
  }
  if (msg.ok) {
    await repo.markManualRunDispatched({
      runId: msg.runId,
      sessionId: msg.sessionId ?? null,
      dispatchedAt: now,
    });
  } else {
    await repo.markRunDispatch({
      runId: msg.runId,
      dispatchStatus: "failed_to_dispatch",
      error: msg.error ?? "dispatch failed",
    });
  }
  await settleManualClaim(msg.ok);
}

async function dispose(): Promise<void> {
  if (disposed) return;
  disposed = true;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  if (!ticking) await finishDispose();
}

async function finishDispose(): Promise<void> {
  await settlePendingReceipts();
  // 释放本进程仍在途的认领，避免下次启动等到 CLAIM_STALE 才回收。
  for (const [runId, context] of inFlight) {
    try {
      // OW-P073：成功回执若仍无法落库，不提前释放给下一进程重发。
      if (context.receipt) continue;
      if (context.trigger === "manual") {
        if (!context.workspaceKey) continue;
        await repo.releaseManualClaim(context.automationId, context.workspaceKey, runId); // OW-P064
      } else {
        await repo.releaseClaim(context.automationId, runId); // OW-P073
      }
    } catch {
      // 忽略：退出路径尽力而为。
    }
  }
  inFlight.clear();
  try {
    repo.close();
  } catch {
    // 忽略。
  }
  process.exit(0);
}

parentPort?.on("message", (event: Electron.MessageEvent) => {
  const msg = event.data as MainToSchedulerMessage;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "scheduler-dispose") {
    void dispose();
    return;
  }
  if (msg.type === "cron-dispatch-result") {
    receiveResult(msg);
    return;
  }
  if (msg.type === "scheduler-wake") {
    log("info", `manual run wake requested automation=${msg.automationId}`);
    requestTick();
  }
});

async function main(): Promise<void> {
  await repo.ensureReady();
  schedulerReady = true;
  log("info", "cron scheduler started");
  requestTick();
  pollTimer = setInterval(requestTick, POLL_INTERVAL_MS);
}

void main().catch((error) => {
  log(
    "error",
    `scheduler bootstrap failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});

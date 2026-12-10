import type {
  AppSessionRef,
  AppTrustedContext,
  OperationSnapshot,
} from "@zcode/session-control/contracts";
import type { AppControlServiceHandle } from "#src/app-control/contract.js";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  ZbotAttentionItem,
  ZbotDelegation,
  ZbotDelegationStatus,
  ZbotSessionRef,
} from "#src/zbot-openzwork/contract.js";
import { delegationStatusOf, toAppRef, toRef } from "#src/zbot-openzwork/session-refs.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";

/** 每次读总览最多核对的最近会话数。 */
const ATTENTION_PROBE_LIMIT = 20;
const SETTLED: readonly ZbotDelegationStatus[] = ["completed", "failed", "interrupted"];

export interface ZbotTrackerPorts {
  store(): Promise<ZbotStore>;
  enabled(): Promise<boolean>;
  client(
    write: boolean,
    signal?: AbortSignal,
  ): Promise<{ handle: AppControlServiceHandle; context: AppTrustedContext }>;
  readLatestReply(target: ZbotSessionRef): Promise<string | undefined>;
  logger: Pick<ServiceLogger, "warn" | "debug">;
  now(): number;
  pollMs: number;
  onChanged(): void;
  onReportWake(): void;
}

export interface ZbotDelegationTracker {
  ensure(): void;
  refreshAttention(store: ZbotStore, open: readonly ZbotDelegation[]): Promise<ZbotDelegation[]>;
  attentionItems(open: readonly ZbotDelegation[]): Promise<ZbotAttentionItem[]>;
  dispose(): void;
}

const operations = (items: readonly ZbotDelegation[]) =>
  items.map((entry) => ({ session: toAppRef(entry.target), commandId: entry.commandId }));

/** 负责未结束委托的后台跟进、总览前待处理复核，以及本机近期会话的待处理列表组装。 */
export function createZbotDelegationTracker(ports: ZbotTrackerPorts): ZbotDelegationTracker {
  let disposed = false;
  let pump: Promise<void> | undefined;
  let pumpController: AbortController | undefined;
  // 修复原因：原 sleep 未传 { once: true } 且定时器到期未移除 abort 监听，导致长等待泄漏监听器并触发
  // MaxListenersExceededWarning；同时暴露 wakeSleep，便于 getOverview 发现待处理已解除时立即唤醒跟进循环。
  let wakeSleep: (() => void) | undefined;

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        if (wakeSleep === finish) wakeSleep = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      wakeSleep = finish;
      signal.addEventListener("abort", finish, { once: true });
    });

  async function settle(
    store: ZbotStore,
    delegation: ZbotDelegation,
    status: ZbotDelegationStatus,
  ) {
    let preview: string | undefined;
    if (status === "completed") {
      preview = await ports.readLatestReply(delegation.target).catch(() => undefined);
    }
    store.updateDelegation(
      delegation.id,
      {
        status,
        attention: null,
        settledAt: ports.now(),
        ...(preview ? { preview } : {}),
      },
      ports.now(),
    );
  }

  async function apply(
    store: ZbotStore,
    open: readonly ZbotDelegation[],
    snapshots: readonly OperationSnapshot<AppSessionRef>[],
  ): Promise<boolean> {
    let dirty = false;
    for (const snapshot of snapshots) {
      const delegation = open.find(
        (entry) =>
          entry.commandId === snapshot.operation.commandId &&
          entry.target.sessionId === snapshot.operation.sessionId,
      );
      const status = delegationStatusOf(snapshot);
      if (!delegation || !status) continue;
      if (SETTLED.includes(status)) {
        await settle(store, delegation, status);
        dirty = true;
        continue;
      }
      const attention = status === "needs_attention" ? snapshot.attention : undefined;
      if (
        status !== delegation.status ||
        attention?.kind !== delegation.attention?.kind ||
        attention?.message !== delegation.attention?.message
      ) {
        store.updateDelegation(
          delegation.id,
          {
            status,
            attention: attention
              ? {
                  kind: attention.kind,
                  ...(attention.message ? { message: attention.message } : {}),
                }
              : null,
          },
          ports.now(),
        );
        dirty = true;
      }
    }
    if (dirty && !disposed) ports.onReportWake();
    return dirty;
  }

  /**
   * 跟进未结束的委托。每轮先取一次即时快照；随后只等待不在待处理状态的命令，
   * 避免待处理命令让 any 模式的等待立即返回而空转。
   */
  async function track(signal: AbortSignal): Promise<void> {
    const store = await ports.store();
    const stopped = () => signal.aborted || disposed;
    while (!stopped()) {
      if (!(await ports.enabled()) || stopped()) return;
      const open = store.openDelegations();
      if (!open.length) return;
      const batch = open.slice(0, 100);
      try {
        const { handle, context } = await ports.client(false, signal);
        const snapshot = await handle.service.control.waitSessions(context, {
          operations: operations(batch),
          mode: "any",
          timeoutMs: 0,
        });
        if (stopped()) return;
        if (await apply(store, batch, snapshot.operations)) ports.onChanged();
        if (stopped()) return;
        const waiting = store
          .openDelegations()
          .slice(0, 100)
          .filter((entry) => entry.status !== "needs_attention");
        if (waiting.length) {
          const result = await handle.service.control.waitSessions(context, {
            operations: operations(waiting),
            mode: "any",
            timeoutMs: ports.pollMs,
          });
          if (stopped()) return;
          if (await apply(store, waiting, result.operations)) ports.onChanged();
        } else {
          await sleep(ports.pollMs, signal);
        }
      } catch (error) {
        if (stopped()) return;
        ports.logger.warn(undefined, `zbot tracking paused (${(error as Error).name})`);
        await sleep(ports.pollMs, signal);
      }
      if (stopped()) return;
      store.pruneSettled();
    }
  }

  return {
    ensure(): void {
      if (pump || disposed) return;
      pumpController = new AbortController();
      pump = track(pumpController.signal).finally(() => {
        pump = undefined;
        pumpController = undefined;
      });
    },

    /**
     * 修复原因：就地处理委托后 ZbotInteraction 会触发 getOverview，但 track() 过滤掉了 needs_attention
     * 并在 30 秒 sleep 中等待，导致卡片和侧栏角标滞留。读总览前对处于 needs_attention 的委托做一次
     * 非阻塞快照核对，状态已推进时当场落库、发变化事件并唤醒后台跟进。
     */
    async refreshAttention(
      store: ZbotStore,
      open: readonly ZbotDelegation[],
    ): Promise<ZbotDelegation[]> {
      if (disposed) return [...open];
      const waiting = open.filter((entry) => entry.status === "needs_attention").slice(0, 100);
      if (!waiting.length) return [...open];
      try {
        const { handle, context } = await ports.client(false);
        const snapshot = await handle.service.control.waitSessions(context, {
          operations: operations(waiting),
          mode: "any",
          timeoutMs: 0,
        });
        if (disposed) return store.openDelegations();
        if (await apply(store, waiting, snapshot.operations)) {
          store.pruneSettled();
          if (!disposed) {
            ports.onChanged();
            wakeSleep?.();
          }
        }
      } catch (error) {
        ports.logger.debug(undefined, `zbot attention refresh skipped (${(error as Error).name})`);
      }
      return store.openDelegations();
    },

    /** 需要本人处理的事项：委托目标，以及本机 Host 上其他等你处理的会话（含助理自己的会话）。 */
    async attentionItems(open: readonly ZbotDelegation[]): Promise<ZbotAttentionItem[]> {
      const items: ZbotAttentionItem[] = open
        .filter((entry) => entry.status === "needs_attention")
        .map((entry) => ({
          session: entry.target,
          title: entry.title,
          delegationId: entry.id,
          ...(entry.attention ? { attention: entry.attention } : {}),
        }));
      try {
        const { handle, context } = await ports.client(false);
        const page = await handle.service.control.listSessions(context, {
          archived: "exclude",
          limit: 200,
        });
        // 修复原因：列表的状态只由项目树按上一轮结果推出（完成、出错或还没有结果），没有「运行中」
        // 和「等你」；等审批的会话第一轮还没结束，状态是未知。所以不按列表状态筛选，最近更新的
        // 本机会话（列表按更新时间倒序）逐条读实时摘要，确认在等你才列入。
        const candidates = page.sessions.filter(
          (entry) =>
            (entry.session.sourceServerId ?? handle.sourceServerId) === handle.sourceServerId &&
            !items.some((item) => item.session.sessionId === entry.session.sessionId),
        );
        const waiting = await Promise.all(
          candidates.slice(0, ATTENTION_PROBE_LIMIT).map(async (entry) => {
            try {
              const live = await handle.service.control.readSession(context, {
                session: entry.session,
                view: "summary",
              });
              return live.view === "summary" && live.summary.status === "needs_attention";
            } catch {
              return false;
            }
          }),
        );
        candidates.forEach((entry, index) => {
          if (waiting[index])
            items.push({
              session: toRef(entry.session, handle.sourceServerId),
              title: entry.title,
            });
        });
      } catch (error) {
        ports.logger.debug(undefined, `zbot attention listing skipped (${(error as Error).name})`);
      }
      return items;
    },

    dispose(): void {
      disposed = true;
      pumpController?.abort();
    },
  };
}

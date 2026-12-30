import { setTimeout as delay } from "node:timers/promises";
import { SessionControlError } from "@zcode/session-control/contracts";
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
import { completionReply } from "#src/zbot-openzwork/automatic-store.js";
import { finalReplyText, type CommandReply } from "./command-reply.js";
import type { ObservationUpdate, TrackedDelegation, ZbotStore } from "#src/zbot-openzwork/store.js";

/** 每次读总览最多核对的最近会话数。 */
const ATTENTION_PROBE_LIMIT = 20;
const WAIT_BATCH_SIZE = 100;
const SETTLED: readonly ZbotDelegationStatus[] = ["completed", "failed", "interrupted"];

export interface ZbotTrackerPorts {
  store(): Promise<ZbotStore>;
  enabled(fresh?: boolean): Promise<boolean>;
  client(
    write: boolean,
    signal?: AbortSignal,
  ): Promise<{ handle: AppControlServiceHandle; context: AppTrustedContext }>;
  readCommandReply(
    target: ZbotSessionRef,
    commandId: string,
    epoch: string,
    signal: AbortSignal,
  ): Promise<CommandReply | undefined>;
  logger: Pick<ServiceLogger, "warn" | "debug">;
  now(): number;
  pollMs: number;
  onChanged(): void;
  onReportWake(): void;
}

export interface ZbotDelegationTracker {
  ensure(restartWait?: boolean): void;
  refreshAttention(store: ZbotStore): Promise<void>;
  attentionItems(open: readonly ZbotDelegation[]): Promise<ZbotAttentionItem[]>;
  dispose(): void;
}

const operations = (items: readonly ZbotDelegation[]) =>
  items.map((entry) => ({ session: toAppRef(entry.target), commandId: entry.commandId }));

export const attentionKey = (session: ZbotSessionRef) =>
  JSON.stringify([session.sourceServerId, session.sessionId]);

export function delegatedAttention(open: readonly ZbotDelegation[]): ZbotAttentionItem[] {
  // 同一会话只挂一份审批界面，委托记录本身仍按命令保留。
  const seen = new Set<string>();
  return open
    .filter((entry) => {
      const key = attentionKey(entry.target);
      if (entry.status !== "needs_attention" || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((entry) => ({
      session: entry.target,
      title: entry.title,
      delegationId: entry.id,
      ...(entry.attention ? { attention: entry.attention } : {}),
    }));
}

/** 负责未结束委托的后台跟进、总览前待处理复核，以及本机近期会话的待处理列表组装。 */
export function createZbotDelegationTracker(ports: ZbotTrackerPorts): ZbotDelegationTracker {
  const lifetime = new AbortController();
  let pump: Promise<void> | undefined;
  let round: AbortController | undefined;
  let requested = false;
  let waitOffset = 0;

  type Client = Awaited<ReturnType<ZbotTrackerPorts["client"]>>;
  type Snapshot = OperationSnapshot<AppSessionRef>;

  async function pause(signal: AbortSignal) {
    try {
      await delay(ports.pollMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  // AppControl 整批返回快照；单个目标的授权或读取失败时，拆批保留其他委托的结果。
  async function probe(
    client: Client,
    batch: TrackedDelegation[],
    signal: AbortSignal,
  ): Promise<Snapshot[]> {
    if (signal.aborted) return [];
    try {
      const result = await client.handle.service.control.waitSessions(client.context, {
        operations: operations(batch),
        mode: "any",
        timeoutMs: 0,
      });
      return result.operations;
    } catch (error) {
      if (signal.aborted) return [];
      if (
        error instanceof SessionControlError &&
        (error.code === "cancelled" || error.code === "unavailable")
      )
        throw error;
      if (batch.length === 1) {
        ports.logger.debug(
          undefined,
          `zbot target observation unavailable (${error instanceof Error ? error.name : "unknown"})`,
        );
        return [];
      }
      const mid = Math.ceil(batch.length / 2);
      const left = await probe(client, batch.slice(0, mid), signal);
      return left.concat(await probe(client, batch.slice(mid), signal));
    }
  }

  async function apply(
    store: ZbotStore,
    batch: TrackedDelegation[],
    snapshots: Snapshot[],
    signal: AbortSignal,
    hostId: string,
  ) {
    const updates: ObservationUpdate[] = [];
    const waitable: TrackedDelegation[] = [];
    for (const snapshot of snapshots) {
      if (signal.aborted) break;
      const { operation } = snapshot;
      const entry = batch.find(
        (item) =>
          item.commandId === operation.commandId &&
          item.target.sessionId === operation.sessionId &&
          item.target.sourceServerId === (operation.session.sourceServerId ?? hostId),
      );
      const status = delegationStatusOf(snapshot);
      if (!entry || !status) continue;
      if (status === "pending" || status === "running")
        waitable.push({
          ...entry,
          observedEpoch: snapshot.epoch,
          observedRevision: snapshot.revision,
        });
      // 同一轮重复收到相同快照时直接沿用订阅。新版本仍由 SQLite 跨窗口仲裁。
      if (entry.observedEpoch === snapshot.epoch && entry.observedRevision === snapshot.revision)
        continue;
      let reply: CommandReply | undefined;
      if (status === "completed") {
        reply = await ports
          .readCommandReply(entry.target, entry.commandId, snapshot.epoch, signal)
          .catch(() => undefined);
        if (signal.aborted) break;
      }
      const attention = status === "needs_attention" ? snapshot.attention : undefined;
      const time = ports.now();
      updates.push({
        id: entry.id,
        version: {
          previousEpoch: entry.observedEpoch,
          epoch: snapshot.epoch,
          revision: snapshot.revision,
        },
        patch: {
          status,
          // 排队输入被撤回和普通准入失败都返回 failed，只有原命令的取消码能确认已取消。
          cancelledBeforeStart:
            status === "failed" && snapshot.reason === "fault.command.inputCancelled",
          attention: attention
            ? { kind: attention.kind, ...(attention.message ? { message: attention.message } : {}) }
            : null,
          ...(SETTLED.includes(status) ? { settledAt: time } : {}),
          ...(reply
            ? {
                preview: finalReplyText(reply),
                completion: completionReply(reply),
              }
            : {}),
        },
      });
    }
    let changed = false;
    // 其他窗口也能关闭插件。所有异步读取（含交付预览）结束后，整批只复核一次实际开关。
    if (updates.length && !signal.aborted && (await ports.enabled(true)) && !signal.aborted) {
      changed = store.applyObservations(updates, ports.now());
    }
    return { changed, waitable };
  }

  async function readBatches(
    store: ZbotStore,
    entries: TrackedDelegation[],
    client: Client,
    signal: AbortSignal,
  ) {
    const waiting: TrackedDelegation[] = [];
    let changed = false;
    try {
      for (let offset = 0; offset < entries.length && !signal.aborted; offset += WAIT_BATCH_SIZE) {
        const batch = entries.slice(offset, offset + WAIT_BATCH_SIZE);
        const snapshots = await probe(client, batch, signal);
        const result = await apply(store, batch, snapshots, signal, client.handle.sourceServerId);
        changed ||= result.changed;
        waiting.push(...result.waitable);
      }
    } finally {
      if (changed && !lifetime.signal.aborted) notify(store);
    }
    return { waiting, changed };
  }

  function notify(store: ZbotStore) {
    store.pruneSettled();
    ports.onReportWake();
    ports.onChanged();
  }

  async function track() {
    const store = await ports.store();
    while (!lifetime.signal.aborted) {
      requested = false;
      if (!(await ports.enabled()) || lifetime.signal.aborted) return;
      const open = store.openForTracking();
      if (!open.length) return;
      round = new AbortController();
      const { signal } = round;
      try {
        const client = await ports.client(false, signal);
        const { waiting } = await readBatches(store, open, client, signal);
        if (signal.aborted) continue;
        if (!waiting.length) {
          await pause(signal);
          continue;
        }
        // 每轮已核对全部快照。长等待在大集合中轮换，只订阅有在途事实的命令。
        if (waitOffset >= waiting.length) waitOffset = 0;
        const batch = waiting.slice(waitOffset, waitOffset + WAIT_BATCH_SIZE);
        waitOffset = (waitOffset + batch.length) % waiting.length;
        const result = await client.handle.service.control.waitSessions(client.context, {
          operations: operations(batch),
          mode: "any",
          timeoutMs: ports.pollMs,
        });
        if (signal.aborted) continue;
        const applied = await apply(
          store,
          batch,
          result.operations,
          signal,
          client.handle.sourceServerId,
        );
        if (signal.aborted) continue;
        if (applied.changed) notify(store);
        if (
          result.status === "unknown" ||
          result.status === "cancelled" ||
          (result.status === "completed" && !applied.changed)
        )
          await pause(signal);
      } catch (error) {
        if (!signal.aborted) {
          ports.logger.warn(undefined, `zbot tracking paused (${(error as Error).name})`);
          await pause(signal);
        }
      } finally {
        round.abort();
        round = undefined;
      }
    }
  }

  function ensure(restartWait = false): void {
    if (lifetime.signal.aborted) return;
    if (pump) {
      // 正在退出的一轮也须看到新的启动请求。只有订阅集合变化才打断正常等待。
      requested = true;
      if (restartWait) round?.abort();
      return;
    }
    requested = false;
    pump = track()
      .catch((error) => {
        if (!lifetime.signal.aborted)
          ports.logger.warn(undefined, `zbot tracking stopped (${(error as Error).name})`);
      })
      .finally(() => {
        pump = undefined;
        if (requested) ensure();
      });
  }

  return {
    ensure,
    async refreshAttention(store) {
      const signal = lifetime.signal;
      const assertOpen = () => {
        if (signal.aborted) throw new SessionControlError("cancelled", "Zbot tracker closed");
      };
      assertOpen();
      const waiting = store.openForTracking("needs_attention");
      if (waiting.length) {
        try {
          const client = await ports.client(false, signal);
          const result = await readBatches(store, waiting, client, signal);
          // 待处理解除会改变订阅集合，长轮询和休眠都必须立即退出。
          if (result.changed && !signal.aborted) round?.abort();
        } catch (error) {
          if (!signal.aborted)
            ports.logger.debug(
              undefined,
              `zbot attention refresh skipped (${(error as Error).name})`,
            );
        }
      }
      assertOpen();
    },

    /** 需要本人处理的事项：委托目标，以及本机 Host 上其他等你处理的会话（含助理自己的会话）。 */
    async attentionItems(open: readonly ZbotDelegation[]): Promise<ZbotAttentionItem[]> {
      const items = delegatedAttention(open);
      try {
        const { handle, context } = await ports.client(false, lifetime.signal);
        // 列表跨来源分页，项目树也不含实时待办状态。先按本机和会话去重，再核查最近 20 条摘要。
        const seen = new Set(items.map((item) => attentionKey(item.session)));
        const candidates: Array<{ session: AppSessionRef; title: string }> = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await handle.service.control.listSessions(context, {
            archived: "exclude",
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });
          if (lifetime.signal.aborted) return items;
          for (const entry of page.sessions) {
            const session = toRef(entry.session, handle.sourceServerId);
            const key = attentionKey(session);
            if (session.sourceServerId !== handle.sourceServerId || seen.has(key)) continue;
            seen.add(key);
            candidates.push(entry);
            if (candidates.length === ATTENTION_PROBE_LIMIT) break;
          }
          cursor = page.nextCursor;
          if (!cursor || cursors.has(cursor)) break;
          cursors.add(cursor);
        } while (candidates.length < ATTENTION_PROBE_LIMIT);
        const waiting = await Promise.all(
          candidates.map(async (entry) => {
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
      lifetime.abort();
      round?.abort();
    },
  };
}

import type { ZbotOverview } from "#src/zbot-openzwork/contract.js";
import { attentionKey, delegatedAttention } from "#src/zbot-openzwork/tracking.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";

/** 面板一次展示的已结束委托条数，存储另有上限。 */
export const OVERVIEW_SETTLED = 50;

export function buildStoredOverview(
  knownEnabled: boolean | undefined,
  overviewStore: ZbotStore | undefined,
  otherAttention: ZbotOverview["attention"],
  sourceServerId?: string,
): ZbotOverview {
  if (!knownEnabled || !overviewStore)
    return { enabled: knownEnabled === true, core: null, delegations: [], attention: [] };
  const row = overviewStore.getAssistant("core");
  const core = row?.projectId
    ? {
        workspacePath: row.workspacePath,
        projectId: row.projectId,
        ...(row.session ? { session: row.session } : {}),
      }
    : null;
  const open = overviewStore.openDelegations().reverse();
  const attention = delegatedAttention(open);
  const delegated = new Set(attention.map((item) => attentionKey(item.session)));
  const companions = overviewStore
    .listAssistants()
    .flatMap((a) =>
      a.kind === "companion" && a.session && a.session.sourceServerId === sourceServerId
        ? [{ name: a.profile.name || a.name, session: a.session }]
        : [],
    );
  return {
    enabled: true,
    core,
    ...(companions.length ? { companions } : {}),
    delegations: [...open, ...overviewStore.recentSettled(OVERVIEW_SETTLED)],
    attention: [
      ...attention,
      ...otherAttention.filter((item) => !delegated.has(attentionKey(item.session))),
    ],
  };
}

export interface OverviewProbe {
  done: Promise<void>;
  shown: Set<string>;
}

/**
 * 同一事件循环轮次内的并发总览共享首轮插件开关查询；首轮发出后跨轮次到达的刷新排入单飞待跑槽位，
 * 既避免突发刷新重复拉起 CLI，又保证跨窗口切换完成后触发的读取不会复用切换前的旧快照。
 */
export function createCausalPluginReader(read: () => Promise<boolean>, isAborted: () => boolean) {
  let active: Promise<boolean> | undefined;
  let sharing = false;
  let queued:
    | {
        promise: Promise<boolean>;
        start: () => void;
        resolve: (value: boolean | PromiseLike<boolean>) => void;
      }
    | undefined;

  function start(): Promise<boolean> {
    const current = read().finally(() => {
      if (active !== current) return;
      sharing = false;
      const next = queued;
      queued = undefined;
      if (next && !isAborted()) next.start();
      else {
        active = undefined;
        next?.resolve(false);
      }
    });
    active = current;
    return current;
  }

  return {
    next(): Promise<boolean> {
      if (!active) {
        const current = start();
        sharing = true;
        queueMicrotask(() => {
          if (active === current) sharing = false;
        });
        return current;
      }
      if (sharing) return active;
      if (!queued) {
        const deferred = Promise.withResolvers<boolean>();
        queued = {
          promise: deferred.promise,
          start: () => void start().then(deferred.resolve, deferred.reject),
          resolve: deferred.resolve,
        };
      }
      return queued.promise;
    },
    invalidate(): void {
      // 开关写入前的排队请求也必须等新读完成，不能用写入意图提前放行。
      const pending = queued;
      active = undefined;
      sharing = false;
      queued = undefined;
      if (pending) pending.resolve(this.next());
    },
    clear(fallback: boolean): void {
      const pending = queued;
      active = undefined;
      sharing = false;
      queued = undefined;
      pending?.resolve(fallback);
    },
  };
}

/**
 * 跨会话实时探测的单飞因果队列：已在途的探测可能先于本次审批完成就读过旧状态；
 * 新到达的刷新排入下一轮（最多保留一轮待跑），并在超时快照与终态不一致时唤醒界面重读。
 */
export function createOverviewProbeQueue(params: {
  run: (store: ZbotStore, gen: number) => Promise<void>;
  isCurrent: (gen: number) => boolean;
  snapshot: () => string;
  onOutdated: () => void;
}) {
  let active: OverviewProbe | undefined;
  let notStarted: OverviewProbe | undefined;
  let queued: { probe: OverviewProbe; start: () => void } | undefined;

  function createProbe(store: ZbotStore, gen: number) {
    let start!: () => void;
    const gate = new Promise<void>((resolve) => {
      start = resolve;
    });
    const probe: OverviewProbe = {
      shown: new Set(),
      done: gate
        .then(() => {
          if (notStarted === probe) notStarted = undefined;
          return params.run(store, gen);
        })
        .finally(() => {
          if (active === probe) {
            const next = queued;
            queued = undefined;
            active = next?.probe;
            notStarted = active;
            next?.start();
          }
          if (probe.shown.size > 0 && params.isCurrent(gen)) {
            const current = params.snapshot();
            if ([...probe.shown].some((shown) => shown !== current)) params.onOutdated();
          }
        }),
    };
    void probe.done.catch(() => undefined);
    return { probe, start };
  }

  return {
    enqueue(store: ZbotStore, gen: number): OverviewProbe {
      // 只共用尚未发起读取的探测。审批完成后到达的刷新不能并入已经读取过旧快照的一轮。
      if (active && active === notStarted) return active;
      if (!active) {
        const { probe, start } = createProbe(store, gen);
        active = probe;
        notStarted = probe;
        start();
        return probe;
      }
      queued ??= createProbe(store, gen);
      return queued.probe;
    },
    clear(): void {
      const pending = queued;
      active = undefined;
      notStarted = undefined;
      queued = undefined;
      pending?.start();
    },
  };
}

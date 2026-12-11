import type { ZbotStore } from "#src/zbot-openzwork/store.js";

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
    | { promise: Promise<boolean>; start: () => void; cancel: (value: boolean) => void }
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
        next?.cancel(false);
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
          cancel: deferred.resolve,
        };
      }
      return queued.promise;
    },
    clear(fallback: boolean): void {
      const pending = queued;
      active = undefined;
      sharing = false;
      queued = undefined;
      pending?.cancel(fallback);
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
  let queued: { probe: OverviewProbe; start: () => void } | undefined;

  function createProbe(store: ZbotStore, gen: number) {
    let start!: () => void;
    const gate = new Promise<void>((resolve) => {
      start = resolve;
    });
    const probe: OverviewProbe = {
      shown: new Set(),
      done: gate
        .then(() => params.run(store, gen))
        .finally(() => {
          if (active === probe) {
            const next = queued;
            queued = undefined;
            active = next?.probe;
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
      if (!active) {
        const { probe, start } = createProbe(store, gen);
        active = probe;
        start();
        return probe;
      }
      queued ??= createProbe(store, gen);
      return queued.probe;
    },
    clear(): void {
      const pending = queued;
      active = undefined;
      queued = undefined;
      pending?.start();
    },
  };
}

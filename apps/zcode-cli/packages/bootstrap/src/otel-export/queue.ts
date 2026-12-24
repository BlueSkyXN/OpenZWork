import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  postOtlp,
  readOtelSnapshot,
  readOtelToken,
  type Delivery,
  type OtelSnapshot,
} from "@zcode/shared/otel-export/node";
import type { OtelSignal } from "@zcode/shared/otel-export";
import type { OtelOptions } from "./contract.js";
import { encode } from "./encode.js";
import type { Observation, Selection } from "./events.js";

const MAX_PENDING = 256;
const BATCH_SIZE = 64;
const BATCH_DELAY_MS = 150;
const CLOSE_BUDGET_MS = 900;
const MAX_RETRY_WAIT_MS = 3000;
const RETRY_STATUS = new Set([429, 502, 503, 504]);

function retryable(result: Delivery) {
  return (
    result.result === "network" ||
    result.result === "timeout" ||
    (result.result === "http" && RETRY_STATUS.has(result.status ?? 0))
  );
}

export function createQueue(options: OtelOptions) {
  const pending: { selection: Selection; fact: Observation }[] = [];
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let writer: { revision: string; id: string; previousEnd: number } | undefined;
  // 一个故障类型仅在首次出现时记录；不让离线 Collector 撑满本地日志。
  const reported = new Set<string>();
  function warn(reason: string) {
    if (reported.has(reason) || abort.signal.aborted) return;
    reported.add(reason);
    options.warn(reason);
  }
  async function select(): Selection {
    try {
      const snapshot = await readOtelSnapshot(options.root);
      return snapshot.config.enabled ? snapshot : undefined;
    } catch {
      warn("configuration");
      return undefined;
    }
  }
  async function deliver(
    snapshot: OtelSnapshot,
    token: string | undefined,
    signal: OtelSignal,
    body: string,
  ) {
    const send = () =>
      postOtlp({
        fetch: options.fetch,
        endpoint: snapshot.config.endpoint,
        signal,
        token,
        body,
        abort: abort.signal,
      });
    let result = await send();
    if (!closing && retryable(result)) {
      const delay = result.retryAfterMs ?? 200 + Math.floor(Math.random() * 100);
      if (delay <= MAX_RETRY_WAIT_MS) {
        await wait(delay, undefined, { signal: abort.signal });
        if (abort.signal.aborted || (await select())?.revision !== snapshot.revision) return;
        result = await send();
      }
    }
    if (result.result !== "ok") warn(result.result);
  }

  async function flush() {
    while (pending.length && !abort.signal.aborted) {
      const batch = pending.splice(0, BATCH_SIZE);
      const snapshots = await Promise.all(batch.map((item) => item.selection));
      if (!snapshots.some(Boolean)) continue;
      const current = await select();
      if (!current) continue;
      const facts = batch
        .filter((_, i) => snapshots[i]?.revision === current.revision)
        .map((item) => item.fact);
      if (!facts.length) continue;
      let token: string | undefined;
      try {
        token = await readOtelToken(current, options.loadCredential);
      } catch {
        warn("credentials");
        continue;
      }
      if (abort.signal.aborted || (token && (await select())?.revision !== current.revision))
        continue;
      // 不同进程的 delta 指标不能共用一条时间序列。切换配置时也不沿用上一目标的实例标识。
      if (writer?.revision !== current.revision) {
        writer = {
          revision: current.revision,
          id: randomUUID(),
          previousEnd: Math.min(
            Date.now(),
            ...facts.map((f) => Math.max(0, f.end - (f.duration ?? 0))),
          ),
        };
      }
      const { id, previousEnd: from } = writer;
      const to = Math.max(from + 1, Date.now());
      writer.previousEnd = to;
      await Promise.all(
        current.config.signals.map(async (signal) => {
          const body = encode(signal, facts, current.config, from, to, id);
          if (body) await deliver(current, token, signal, body);
        }),
      );
    }
  }
  function drain(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    return (draining ??= flush()
      .catch(() => warn("delivery"))
      .finally(() => {
        draining = undefined;
        if (pending.length && !abort.signal.aborted) return drain();
      }));
  }

  function enqueue(selection: Selection, fact: Observation) {
    if (closing) return;
    if (pending.length >= MAX_PENDING) {
      warn("queue_full");
      return;
    }
    pending.push({ selection, fact });
    const endOfTurn = fact.name === "invoke_agent";
    if (!draining && (!timer || endOfTurn)) {
      // 轮次结束即投递，避免短任务退出时才首次请求 Host 解密令牌。
      clearTimeout(timer);
      timer = setTimeout(() => void drain(), endOfTurn ? 0 : BATCH_DELAY_MS);
      timer.unref();
    }
  }
  async function shutdown(remainingMs = CLOSE_BUDGET_MS) {
    clearTimeout(timer);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      if (remainingMs <= 0) return;
      await Promise.race([
        drain(),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, Math.min(CLOSE_BUDGET_MS, remainingMs));
        }),
      ]);
    } finally {
      clearTimeout(deadline);
      abort.abort();
      pending.length = 0;
    }
  }
  return { select, enqueue, close: (remainingMs?: number) => (closing ??= shutdown(remainingMs)) };
}

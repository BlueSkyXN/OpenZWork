import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { AssistantState, ReportEvent } from "./contract.js";
import { readDelivery } from "./delivery.js";
import { isClosed } from "./operations.js";
import { inputDigest } from "./requests.js";

type Activity = Awaited<ReturnType<ExtensionContext["sessions"]["zbotCompanionActivity"]>>;
type Run = Activity["runs"][number] & { delivery?: ReportEvent["delivery"] };
export const COMPANION_RUN_ID_LIMIT = 200;

export function followCompanions(ctx: ExtensionContext, state: AssistantState, ports: {
  changed(): void; save(indexChanged?: boolean): Promise<void>; automatic(): boolean; report(): void; locale(): string; error(e: unknown): void;
}) {
  const newer = (a: { at: number; id: string }, b: { at: number; id: string }) => a.at > b.at || (a.at === b.at && a.id > b.id);
  let current: { bots: Activity["bots"]; runs: Run[] } = { bots: [], runs: [] };
  let disposed = false, again = false;
  let pending: Promise<void> | undefined;
  let checkpointPending = false;
  let receiptsChanged = false;
  const seen = new Set(state.companionRunIds ?? []);
  const notices = new Map<string, { title: string; waiting: boolean }>();

  async function refresh() {
    do {
      again = false;
      const value = await ctx.sessions.zbotCompanionActivity();
      if (disposed) return;
      const cached = new Map(current.runs.map((r) => [r.id, r]));
      const runs: Run[] = [];
      for (const run of value.runs) {
        let delivery = cached.get(run.id)?.delivery;
        if (!delivery && run.status === "completed") {
          // 定时输入使用 runId 作为 commandId。同一助理后来的手动答复不能充当这次交付。
          const source = await readDelivery(ctx.sessions, { sessionId: run.session, commandId: run.id },
            () => !disposed, 0, 800).catch(() => undefined);
          if (disposed) return;
          if (source) delivery = { text: source.text, files: source.files.map((file) => file.name) };
        }
        runs.push(delivery ? { ...run, delivery } : run);
      }
      const next = { bots: value.bots, runs };
      if (JSON.stringify(current) !== JSON.stringify(next)) { current = next; ports.changed(); }
      // 旧版只保留百条身份。升级时记住这页的历史下界，之后按精确 ID 核对，保留同毫秒完成的不同运行。
      const initialize = state.companionHistoryFloor === undefined && runs.length > 0;
      if (initialize) {
        const prior = seen.size >= 100 ? runs.filter(r => seen.has(r.id)) : [];
        const earliest = prior.reduce<Run | undefined>((a,b) => !a || newer(a,b) ? b : a, undefined);
        state.companionHistoryFloor = earliest ? { at: earliest.at, id: earliest.id } : null;
        receiptsChanged = true;
      }
      const floor = state.companionHistoryFloor;
      const completed = runs.filter(r => !seen.has(r.id) && (!floor || !newer(floor, r)) &&
        (r.status !== "completed" || r.delivery || !ports.automatic()));
      const waiting = value.bots.filter((b) => b.waiting && !state.items.some((i) => !isClosed(i.status) && i.operation?.sessionId === b.session));
      const arrivals = waiting.filter((b) => !state.companionWaiting?.includes(b.session));
      const ids = waiting.map((b) => b.session);
      const waitingChanged = JSON.stringify(ids) !== JSON.stringify(state.companionWaiting ?? []);
      const needsCompact = seen.size > COMPANION_RUN_ID_LIMIT && runs.length > 0;
      if (completed.length || needsCompact || initialize || waitingChanged) {
        if (completed.length || needsCompact) {
          for (const r of completed.toReversed()) {
            seen.delete(r.id);
            seen.add(r.id);
          }
          let evicted = false;
          if (seen.size > COMPANION_RUN_ID_LIMIT && runs.length > 0) {
            const activePageIds = new Set(runs.map((r) => r.id));
            for (const id of seen) {
              if (seen.size <= COMPANION_RUN_ID_LIMIT) break;
              if (!activePageIds.has(id)) {
                seen.delete(id);
                evicted = true;
              }
            }
          }
          if (evicted && runs.length > 0) {
            // 仅淘汰已离开当前可见页的旧身份，并将历史下界单调推进到本页最早记录，防止删记录后旧运行重报。
            const tail = runs.reduce((a, b) => (newer(a, b) ? b : a));
            if (!state.companionHistoryFloor || newer(tail, state.companionHistoryFloor)) {
              state.companionHistoryFloor = { at: tail.at, id: tail.id };
            }
          }
          if (completed.length || evicted) {
            state.companionRunIds = [...seen];
            receiptsChanged = true;
          }
        }
        state.companionWaiting = ids;
        if (ports.automatic()) {
          for (const run of completed.toReversed()) state.events.push({
            key: "zbot-run/" + run.id, commandId: run.id, sessionId: run.session, status: run.status, sequence: 0,
            ...(run.delivery ? { delivery: run.delivery } : {}),
          });
        }
        for (const item of arrivals) notices.set("waiting/" + item.session, { title: item.name, waiting: true });
        for (const run of completed) notices.set("run/" + run.id, { title: run.name, waiting: false });
        if (completed.length || receiptsChanged || initialize || waitingChanged) {
          checkpointPending = true;
        }
      }
      if (!checkpointPending) continue;
      await ports.save(receiptsChanged || initialize);
      receiptsChanged = false;
      checkpointPending = false;
      if (disposed) return;
      ports.report();
      const zh = ports.locale().startsWith("zh");
      for (const [key, notice] of notices) {
        const body = notice.waiting ? (zh ? "等你处理" : "Needs your attention") : (zh ? "定时运行已有结果" : "Scheduled result available");
        await ctx.notifications.show({ title: notice.title, body, target: { view: "home", anchor: inputDigest(key) } }).catch(ports.error);
      }
      notices.clear();
    } while (again && !disposed);
  }
  function read() {
    if (disposed || typeof ctx.sessions.zbotCompanionActivity !== "function") return Promise.resolve();
    if (pending) { again = true; return pending; }
    pending = refresh().catch((error) => { if (!disposed) ports.error(error); }).finally(() => { pending = undefined; });
    return pending;
  }
  function snapshot(anchor?: string) {
    const keys = anchor ? [...current.runs.map((r) => "run/" + r.id), ...current.bots.filter((b) => b.waiting).map((b) => "waiting/" + b.session)] : [];
    return { ...current, focus: keys.find((key) => inputDigest(key) === anchor) };
  }
  const timer = setInterval(read, 30000);
  timer.unref();
  void read();
  return { snapshot, changed: read, dispose() { disposed = true; clearInterval(timer); } };
}

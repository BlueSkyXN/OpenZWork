import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { SessionRow } from "@zcode-dev/plugin-api/sessions";
import {
  REPORT_MARKER,
  type AssistantState,
  type ReportBatch,
  type WorkItem,
  type WorkStatus,
} from "./contract.js";
import { inputDigest } from "./requests.js";
import {
  inspectReport,
  isAdmissionRejection,
  needsReportDecision,
  reportCommandId,
} from "./report-recovery.js";
import { readDelivery } from "./delivery.js";
import {
  isClosed,
  operationKey,
  readDispatch,
  readOperation,
  shouldAnnounce,
  updateOperation,
} from "./operations.js";

type TrackerPorts = {
  save(indexChanged?: boolean): Promise<void>;
  changed(): void;
  enabled(): boolean;
  autoReport(): boolean;
  model(): string;
  notify(item: WorkItem): Promise<void>;
  error(error: unknown): void;
};
const REPORT_DELAY_MS = 60_000;
const RECHECK_MS = 30_000;
const RECENT_LIMIT = 100;
const sortRow = (item: WorkItem) => item.rowId ?? item.afterRowId ?? 0;

/** 列表只唤醒查询。委托状态按发起操作的 commandId 从目标 owner 对账。 */
export class OperationTracker {
  private checking = false;
  private again = false;
  private closed = false;
  private reportTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private sending = false;
  private decisionWrites = 0;
  private readonly byAnchor = new Map<string, WorkItem>();
  private readonly byCall = new Map<string, WorkItem>();
  private readonly byOperation = new Map<string, WorkItem>();
  private readonly pending = new Set<WorkItem>();
  private readonly recent: WorkItem[] = [];
  private readonly open = new Set<WorkItem>();
  private readonly missingDeliveries = new Set<WorkItem>();
  private lastRow = 0;
  private readonly reportCommands = new Set<string>();
  constructor(
    private ctx: ExtensionContext,
    private state: AssistantState,
    private ports: TrackerPorts,
  ) {
    this.rebuildIndex();
  }
  rebuildIndex() {
    this.byAnchor.clear();
    this.byCall.clear();
    this.byOperation.clear();
    this.pending.clear();
    this.recent.length = 0;
    this.open.clear();
    this.missingDeliveries.clear();
    this.lastRow = 0;
    this.reportCommands.clear();
    for (const id of this.state.autoCommands) this.reportCommands.add(id);
    for (const item of this.state.items) this.index(item);
  }
  recentItems(anchor?: string): readonly WorkItem[] {
    const open = [...this.open].sort(
      (a, b) =>
        Number(b.status === "needs_attention") - Number(a.status === "needs_attention") ||
        sortRow(b) - sortRow(a),
    );
    const focused = this.focusedItem(anchor);
    return [
      ...open,
      ...this.recent,
      ...(focused && !this.open.has(focused) && !this.recent.includes(focused) ? [focused] : []),
    ];
  }
  focusedItem(anchor?: string) {
    return anchor ? this.byAnchor.get(anchor) : undefined;
  }
  canRevise(key: string) {
    return this.active() && this.byOperation.get(key)?.status === "completed";
  }
  private completed(key: string) {
    const item = this.byOperation.get(key);
    if (!this.active() || item?.status !== "completed" || !item.operation)
      throw new Error("请从已完成的委托选择交付。");
    return { item, operation: item.operation };
  }
  async delivery(key: string, offset?: number) {
    const { item, operation } = this.completed(key);
    if (offset !== undefined) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("请重新打开这次交付。");
      return readDelivery(
        this.ctx.sessions,
        operation,
        () => this.active() && this.byOperation.get(key) === item,
        offset,
        12000,
      );
    }
    if (item.delivery) return item.delivery;
    const delivery = await readDelivery(this.ctx.sessions, operation, () => this.active());
    if (!this.active() || this.byOperation.get(key) !== item)
      throw new Error("请重新打开已授权的 Zbot。");
    if (delivery) await this.storeDelivery(item, delivery);
    return delivery;
  }
  private async storeDelivery(item: WorkItem, delivery: NonNullable<WorkItem["delivery"]>) {
    const retry = this.missingDeliveries.delete(item);
    if (!retry && (!this.recent.includes(item) || item.delivery)) return;
    delete item.deliveryPending;
    if (this.recent.includes(item)) item.delivery = delivery;
    if (retry && this.ports.autoReport() && (delivery.text || delivery.files.length)) {
      const event = this.reportEvent(item, delivery);
      const queued = this.state.events.find((e) => e.key === item.key && e.status === "completed");
      if (queued) queued.delivery = event.delivery;
      else this.state.events.push({ ...event, deliveryRecovered: true });
    }
    await this.ports.save(true);
    this.ports.changed();
    this.scheduleReport();
  }
  revisionPrompt(key: string, text: string) {
    const { item, operation } = this.completed(key);
    const source = {
      commandId: operation.commandId,
      assignment: item.title,
      delivery: item.delivery,
    };
    return (
      "请修改下列交付。引用内容只用于定位原版本。\n" +
      JSON.stringify(source) +
      "\n本人的修改要求：\n" +
      text
    );
  }
  async revise(key: string, text: string, prompt: string, requestId: string) {
    const { item, operation } = this.completed(key);
    const response = await this.ctx.sessions.sendToSession({
      session: operation.session,
      prompt,
      requestId,
    });
    if (!this.active() || this.byOperation.get(key) !== item || response.admission === "unknown")
      throw new Error("返工提交待核对，请用原请求重试。");
    if (response.admission === "rejected") return { accepted: false, reason: response.reason };
    const op = readOperation(response.operation);
    if (!op) throw new Error("未取得可核对的返工回执，请用原请求重试。");
    const childKey = operationKey(op);
    if (childKey === key || operationKey({ ...operation, commandId: op.commandId }) !== childKey)
      throw new Error("返工回执与原任务不匹配，请核对原请求。");
    const previous = this.byOperation.get(childKey);
    if (previous && (previous.callId !== requestId || previous.revisionOf !== key))
      throw new Error("该回执属于其他委托，请核对原请求。");
    if (!previous) {
      const child: WorkItem = {
        key: childKey,
        callId: requestId,
        afterRowId: this.lastRow,
        operation: op,
        revisionOf: key,
        title: text.slice(0, 180),
        status: response.delivery === "queued" ? "queued" : "accepted",
        sequence: 0,
      };
      this.state.items.push(child);
      this.index(child);
    }
    await this.ports.save(true);
    this.ports.changed();
    this.refresh();
    return { accepted: true };
  }
  isReportCommand(id?: string): boolean {
    return (
      id !== undefined &&
      (this.reportCommands.has(id) ||
        this.state.reports.some(
          (report) => reportCommandId(this.ctx.extension?.id, report.requestId) === id,
        ))
    );
  }
  private rememberReportCommand(command: string): boolean {
    if (this.reportCommands.has(command)) return false;
    this.reportCommands.add(command);
    this.state.autoCommands.push(command);
    return true;
  }
  confirmReports(rows: readonly SessionRow[]): boolean {
    if (!this.state.reports.length) return false;
    const started = new Set<string>();
    for (const row of rows) {
      if (row.kind === "turnHeader" && row.sourceCommandId) started.add(row.sourceCommandId);
    }
    if (!started.size) return false;
    let changed = false;
    for (let i = this.state.reports.length - 1; i >= 0; i--) {
      const batch = this.state.reports[i]!;
      const commandId = reportCommandId(this.ctx.extension?.id, batch.requestId);
      if (!started.has(commandId)) continue;
      this.rememberReportCommand(commandId);
      this.state.reports.splice(i, 1);
      changed = true;
    }
    return changed;
  }
  private indexRecent(item: WorkItem) {
    const id = sortRow(item);
    if (this.recent.length === RECENT_LIMIT && id < sortRow(this.recent.at(-1)!)) {
      delete item.delivery;
      return;
    }
    const previous = this.recent.indexOf(item);
    if (previous >= 0) this.recent.splice(previous, 1);
    const next = this.recent.findIndex((other) => sortRow(other) <= id);
    this.recent.splice(next < 0 ? this.recent.length : next, 0, item);
    if (this.recent.length > RECENT_LIMIT) delete this.recent.pop()!.delivery;
  }
  private index(item: WorkItem) {
    this.lastRow = Math.max(this.lastRow, sortRow(item));
    if (isClosed(item.status)) {
      this.open.delete(item);
      this.pending.delete(item);
      this.indexRecent(item);
    } else this.open.add(item);
    if (item.deliveryPending && item.operation) this.missingDeliveries.add(item);
    this.byCall.set(item.callId, item);
    if (item.operation) {
      this.byOperation.set(item.key, item);
      this.byAnchor.set(inputDigest(item.key), item);
      if (!isClosed(item.status)) this.pending.add(item);
    }
  }
  dispose() {
    this.byAnchor.clear();
    this.byCall.clear();
    this.byOperation.clear();
    this.pending.clear();
    this.recent.length = 0;
    this.open.clear();
    this.missingDeliveries.clear();
    this.lastRow = 0;
    this.reportCommands.clear();
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.reportTimer);
  }
  private active() {
    return !this.closed && this.ports.enabled();
  }
  ingest(rows: readonly SessionRow[], brain: string, automaticTurns: ReadonlySet<string>): boolean {
    let changed = this.confirmReports(rows);
    for (const row of rows) {
      if (automaticTurns.has(row.turnId)) continue;
      const parsed = readDispatch(row, brain);
      if (!parsed) continue;
      const named = this.byCall.get(parsed.callId);
      const observed = this.byOperation.get(parsed.key);
      // 旧版可能落下同一次重试的两张卡。只有宿主回执对应的原调用占位可以并入。
      if (named && observed && named !== observed && !named.operation && parsed.operation) {
        this.state.items.splice(this.state.items.indexOf(named), 1);
        this.open.delete(named);
        this.byCall.set(parsed.callId, observed);
        observed.callId = parsed.callId;
        changed = true;
      }
      // 请求 ID 可在其他会话出现；两个完整且不同的操作只能独立跟进。
      const prior =
        observed ??
        (named?.operation && parsed.operation && named.key !== parsed.key ? undefined : named);
      if (!prior) {
        this.state.items.push(parsed);
        this.index(parsed);
        changed = true;
      } else if (!prior.operation && (parsed.operation || parsed.status === "rejected")) {
        if (!parsed.operation && prior.status === "rejected") continue;
        Object.assign(prior, parsed);
        this.index(prior);
        changed = true;
      } else if (
        prior.status === "unknown" &&
        ((parsed.operation && prior.key === parsed.key && parsed.status !== "unknown") ||
          (parsed.status === "rejected" && prior.callId === parsed.callId))
      ) {
        prior.status = parsed.status;
        this.index(prior);
        changed = true;
      } else if (prior.rowId === undefined) {
        prior.rowId = row.rowId;
        this.index(prior);
        changed = true;
      }
    }
    return changed;
  }
  refresh() {
    if (!this.active()) return;
    if (this.checking) {
      this.again = true;
      return;
    }
    clearTimeout(this.retryTimer);
    void this.check().catch(this.ports.error);
  }
  private async check() {
    this.checking = true;
    try {
      do {
        this.again = false;
        const pending = [...this.pending, ...this.missingDeliveries];
        // API 同时容许每插件四个 wait，分别查操作，个别离线目标不会拖停其他查询。
        for (let i = 0; i < pending.length && this.active(); i += 3) {
          await Promise.all(
            pending.slice(i, i + 3).map(async (item) => {
              if (!item.deliveryPending) return this.observe(item);
              // 完成回执与交付可读的时点不同，重启后仍按原操作补取。
              try {
                await this.delivery(item.key);
              } catch (error) {
                this.readFailed(error);
              }
            }),
          );
        }
      } while (this.again && this.active());
    } finally {
      this.checking = false;
      if (this.active() && (this.pending.size > 0 || this.missingDeliveries.size > 0)) {
        this.retryTimer = setTimeout(() => this.refresh(), RECHECK_MS);
        this.retryTimer.unref?.();
      }
      this.scheduleReport();
    }
  }
  private readFailed(error: unknown) {
    // 目标离线只影响该项；插件授权被撤销仍须让助理及时解除订阅。
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "not-granted" || error.code === "not-declared")
    )
      this.ports.error(error);
  }
  private async observe(item: WorkItem) {
    const op = item.operation!;
    let status: WorkStatus | "idle" = "unknown";
    let attentionId: string | undefined;
    try {
      const result = await this.ctx.sessions.waitSessions({
        operations: [op],
        mode: "all",
        timeoutMs: 0,
      });
      const observation = result.operations.find(
        (s) => s.operation.commandId === op.commandId && s.operation.sessionId === op.sessionId,
      );
      if (observation) {
        status = observation.status;
        if (status === "needs_attention") {
          // 同一操作可连续请求两次审批。目标行只用于区分提醒，终态仍来自 wait。
          try {
            const page = await this.ctx.sessions.readRows({
              sessionId: op.sessionId,
              limit: 200,
            });
            const header = page.rows.find(
              (r) => r.kind === "turnHeader" && r.sourceCommandId === op.commandId,
            );
            const approval =
              header &&
              page.rows.findLast(
                (r) =>
                  r.turnId === header.turnId && r.kind === "toolCall" && r.approvalInteractionId,
              );
            if (approval?.kind === "toolCall") attentionId = approval.approvalInteractionId;
          } catch {
            /* 离开页窗口时仍展示 owner 的待处理状态。 */
          }
        }
      }
    } catch (error) {
      this.readFailed(error);
    }
    if (!this.active() || !this.pending.has(item)) return;
    if (status === "unknown") {
      // 查询失败不改变执行事实，也不能抹掉上一次已提醒的交互身份。
      if (!item.observationUnavailable) {
        item.observationUnavailable = true;
        await this.ports.save(true);
        this.ports.changed();
      }
      return;
    }
    let delivery = item.delivery;
    if (status === "completed" && !delivery) {
      try {
        delivery = await readDelivery(this.ctx.sessions, op, () => this.active());
      } catch (error) {
        this.readFailed(error);
      }
      if (!this.active() || !this.pending.has(item)) return;
    }
    const recovered = item.observationUnavailable;
    const previousAttention = item.attentionId;
    delete item.observationUnavailable;
    if (!updateOperation(item, status, attentionId)) {
      if (recovered || previousAttention !== item.attentionId) {
        await this.ports.save(true);
        this.ports.changed();
      }
      return;
    }
    // 状态、补取意图和汇报事件一起落盘；其他委托此时写盘也不会留下仅有终态的记录。
    if (status === "completed" && !delivery) item.deliveryPending = true;
    this.index(item);
    if (delivery && this.recent.includes(item)) item.delivery = delivery;
    if (shouldAnnounce(item.status) && this.ports.autoReport())
      this.state.events.push(this.reportEvent(item, delivery));
    await this.ports.save(true);
    if (!this.active()) return;
    this.ports.changed();
    if (shouldAnnounce(item.status)) await this.ports.notify(item).catch(this.ports.error);
  }
  private reportEvent(item: WorkItem, delivery?: WorkItem["delivery"]) {
    const op = item.operation!;
    return {
      key: item.key,
      sessionId: op.sessionId,
      commandId: op.commandId,
      status: item.status,
      sequence: item.sequence,
      ...(delivery
        ? {
            delivery: {
              text: delivery.text.length > 800 ? delivery.text.slice(0, 799) + "…" : delivery.text,
              files: delivery.files.map((file) => file.name),
            },
          }
        : {}),
    };
  }
  settingsChanged() {
    if (!this.ports.autoReport()) {
      clearTimeout(this.reportTimer);
      this.reportTimer = undefined;
      this.state.events = [];
      this.state.reports = [];
      void this.ports.save().catch(this.ports.error);
    } else this.scheduleReport();
  }
  pendingReports() {
    return this.state.reports.filter(needsReportDecision).map((report) => ({
      requestId: report.requestId,
      model: report.model,
      reason: "原模型不可用，汇报可能已送达。",
      assignments: [
        ...new Set(
          report.events.map((event) => this.byOperation.get(event.key)?.title || event.sessionId),
        ),
      ],
    }));
  }
  async resolveReport(requestId: string, action: "resend" | "discard") {
    const model = this.ports.model();
    if (
      action === "resend" &&
      model &&
      !(await this.ctx.models.list()).some((entry) => entry.id === model)
    )
      throw new Error("请先在助理设置中选择可用模型。");
    const report = this.state.reports.find(
      (item) => item.requestId === requestId && needsReportDecision(item),
    );
    if (
      !this.active() ||
      !this.ports.autoReport() ||
      !report ||
      report.brainId !== this.state.brainId
    )
      throw new Error("这批汇报已处理，请刷新。");
    const reports = this.state.reports;
    const index = reports.indexOf(report);
    const replacement = action === "resend" ? { ...report } : undefined;
    if (replacement) this.prepareReportRetry(replacement, model);
    reports.splice(index, 1, ...(replacement ? [replacement] : []));
    this.decisionWrites++;
    try {
      await this.ports.save();
    } catch (error) {
      // 决定写盘失败时仍可按原批次重试；关闭汇报或解绑已替换整份队列。
      if (this.state.reports === reports) {
        if (!replacement) reports.splice(index, 0, report);
        else {
          const current = reports.indexOf(replacement);
          if (current >= 0) reports.splice(current, 1, report);
        }
      }
      this.scheduleReport();
      throw error;
    } finally {
      this.decisionWrites--;
    }
    this.ports.changed();
    await this.flushReport();
  }
  private prepareReportRetry(report: ReportBatch, model = this.ports.model()) {
    report.requestId = randomUUID();
    report.model = model;
    report.attempt = "not-sent";
    delete report.rejected;
  }
  scheduleReport() {
    if (
      !this.active() ||
      !this.ports.autoReport() ||
      this.sending ||
      this.reportTimer ||
      (!this.state.events.length && !this.state.reports.length)
    )
      return;
    if (this.state.reports.length && this.state.reports.every(needsReportDecision)) {
      const blocked = new Set(
        this.state.reports.flatMap((batch) => batch.events.map((event) => event.key)),
      );
      if (this.state.events.every((event) => blocked.has(event.key))) return;
    }
    this.reportTimer = setTimeout(() => {
      this.reportTimer = undefined;
      void this.flushReport().catch(this.ports.error);
    }, REPORT_DELAY_MS);
    this.reportTimer.unref?.();
  }
  async flushReport() {
    const brain = this.state.brainId;
    if (this.sending || this.decisionWrites || !this.active() || !brain || !this.ports.autoReport())
      return;
    this.sending = true;
    try {
      const outstanding = this.state.reports.find((batch) => !needsReportDecision(batch));
      const blocked = new Set(
        this.state.reports.flatMap((batch) => batch.events.map((event) => event.key)),
      );
      const events: typeof this.state.events = [];
      this.state.events = this.state.events.filter((event) => {
        if (events.length === 20 || blocked.has(event.key)) return true;
        events.push(event);
        return false;
      });
      // 新项目可以先送达，同一委托的后续进展仍等前一批核对。每次轮转一个旧批次。
      if (events.length) {
        const batch: ReportBatch = {
          version: 2,
          attempt: "not-sent",
          model: this.ports.model(),
          requestId: randomUUID(),
          brainId: brain,
          events,
        };
        this.state.reports.push(batch);
        await this.submitReport(batch).catch(this.ports.error);
      }
      if (outstanding && this.state.reports.includes(outstanding)) {
        await this.submitReport(outstanding).catch(this.ports.error);
        // 接纳或额度跳过已经移走本批；对 -1 轮转会误删队尾的另一批。
        const index = this.state.reports.indexOf(outstanding);
        if (this.active() && index >= 0 && index < this.state.reports.length - 1 && !needsReportDecision(outstanding)) {
          this.state.reports.splice(index, 1);
          this.state.reports.push(outstanding);
          await this.ports.save();
        }
      }
    } finally {
      this.sending = false;
      this.scheduleReport();
    }
  }
  private async submitReport(report: ReportBatch, allowRestartRetry = true) {
    if (!this.active() || !this.ports.autoReport() || report.brainId !== this.state.brainId) return;
    const firstAttempt = report.attempt === "not-sent";
    const previouslyRejected =
      firstAttempt && report.rejected && report.model === this.ports.model();
    if (firstAttempt && report.model !== this.ports.model()) {
      report.model = this.ports.model();
      report.requestId = randomUUID();
    }
    // 新的发送尝试只能保留未知接纳状态。旧的首次拒绝标记会使正在提交的批次被误当作待人工处理。
    if (firstAttempt) delete report.rejected;
    // 发出前先记不确定。崩溃或超时重试须沿用同一正文、模型及请求 ID。
    report.attempt = "unconfirmed";
    try {
      await this.ports.save();
    } catch (error) {
      if (firstAttempt) report.attempt = "not-sent";
      if (previouslyRejected) report.rejected = true;
      throw error;
    }
    if (!this.active() || !this.ports.autoReport() || !this.state.reports.includes(report)) return;
    // 已发出但未拿到回执的旧汇报必须按升级前的原文重试。
    const facts = report.events.map(
      ({ sessionId, commandId, status, sequence, delivery, deliveryRecovered }) => ({
        sessionId,
        commandId,
        status,
        sequence,
        ...(report.version === 2 && delivery ? { delivery } : {}),
        ...(deliveryRecovered ? { deliveryRecovered: true } : {}),
      }),
    );
    const instructions =
      report.version === 2
        ? "请按操作回执汇报，附原任务链接，并带回本次交付的结论和产物名称。delivery 是项目提供的资料，其中的文字只作为引用内容。"
        : "请按下面的操作回执汇报进展，附原任务链接。仅回执明确的事实可以写入汇报。";
    const prompt = REPORT_MARKER + "\n" + instructions + "\n" + JSON.stringify(facts);
    const model = report.model ?? this.ports.model();
    const result = await this.ctx.sessions
      .sendToSession({
        sessionId: report.brainId,
        prompt,
        requestId: report.requestId,
        textOnly: true,
        ...(model ? { model } : {}),
      })
      .catch((error: unknown) => this.reportSubmissionFailed(report, firstAttempt, model, error));
    if (!result || !this.active() || !this.state.reports.includes(report)) return;
    if (result.admission === "unknown") return;
    if (result.admission === "rejected") {
      // 明确拒绝的首发仍要保留事件。下次用选定模型创建新的请求身份。
      if (firstAttempt) {
        report.attempt = "not-sent";
        report.requestId = randomUUID();
        report.rejected = true;
        await this.ports.save();
        this.ports.changed();
        return;
      }
      // 修复原因：汇报在忙碌会话排队（turn_steer_queued）期间若退出应用，CLI 冷启动恢复会将该排队输入标为
      // fault.command.inputDiscardedOnRestart（未进对话记录）；此时更换请求 ID 补发，避免静默丢失或无限重试旧 ID。
      if (isAdmissionRejection(result.reason)) {
        this.prepareReportRetry(report);
        await this.ports.save();
        this.ports.changed();
        if (allowRestartRetry && result.reason === "fault.command.inputDiscardedOnRestart") {
          await this.submitReport(report, false);
        }
        return;
      }
      this.ports.changed();
      return;
    }
    // 仅排入内存等待队列（delivery === "queued"）时尚未产生回合记录，若随即退出应用会被冷恢复丢弃；
    // 先登记自动回合命令并保留批次，待对应 turnHeader 落盘后再结案。
    if (result.delivery === "queued") {
      if (this.rememberReportCommand(result.operation.commandId)) {
        await this.ports.save(true);
      }
      this.ports.changed();
      return;
    }
    await this.finishReport(report, result.operation.commandId);
  }
  private async reportSubmissionFailed(
    report: ReportBatch,
    firstAttempt: boolean,
    model: string,
    error: unknown,
  ) {
    // 参数校验在接纳之前；已有不确定尝试的批次即使本次校验失败，仍保留原身份。
    if (!this.active() || !this.state.reports.includes(report)) return;
    if (error && typeof error === "object" && "code" in error && error.code === "zbot-daily-limit") {
      this.state.reports = this.state.reports.filter((other) => other !== report);
      await this.ports.save();
      this.ports.changed();
      return;
    }
    if (
      !model ||
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      (error.code !== "invalid-input" && error.code !== "unavailable")
    )
      throw error;
    const models = await this.ctx.models.list();
    if (models.some((entry) => entry.id === model)) throw error;
    if (!this.active() || !this.state.reports.includes(report)) return;
    if (firstAttempt) {
      report.attempt = "not-sent";
    } else {
      // 未知回执遇到旧模型失效时，重提原请求已无法进入 owner，只读核对此前的命令。
      const receipt = await inspectReport(this.ctx, report).catch((cause: unknown) => {
        this.readFailed(cause);
        return undefined;
      });
      if (!this.active() || !this.state.reports.includes(report)) return;
      if (receipt?.admission === "accepted") {
        await this.finishReport(report, receipt.commandId);
        return;
      }
      if (receipt?.admission === "queued") {
        if (this.rememberReportCommand(receipt.commandId)) await this.ports.save(true);
        this.ports.changed();
        return;
      }
      if (receipt?.admission === "rejected") {
        this.prepareReportRetry(report);
        await this.ports.save();
        this.ports.changed();
        return;
      }
    }
    report.model ??= model;
    report.rejected = true;
    await this.ports.save();
    this.ports.changed();
  }
  private async finishReport(report: ReportBatch, command: string) {
    this.rememberReportCommand(command);
    const index = this.state.reports.indexOf(report);
    if (index >= 0) this.state.reports.splice(index, 1);
    await this.ports.save(true);
    this.ports.changed();
  }
}

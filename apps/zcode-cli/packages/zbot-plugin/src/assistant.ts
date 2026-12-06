import {followCompanions} from "./companion-activity.js";
import { watch, type FSWatcher } from "node:fs";
import { randomUUID } from "node:crypto";
import { assistantPresence, submitAssistantInput } from "./assistant-session.js";
import type { Disposable, ExtensionContext, ExtensionModel, ViewInstance } from "@zcode-dev/plugin-api";
import type { SessionInteractionsEvent, SessionRow, SessionRowsEvent } from "@zcode-dev/plugin-api/sessions";
import { resetBrainState, type AssistantState, type SendIntent, type WorkItem } from "./contract.js";
import { record, sessionId } from "./operations.js";
import { acceptMirror, readMirrorRequest } from "./private-mirror.js";
import { saveState } from "./storage.js";
import { createCheckpointWriter } from "./checkpoint.js";
import { inputDigest, readReceipt, requestIdentity, storeReceipt, type InputReceipt } from "./requests.js";
import { OperationTracker } from "./tracker.js";
import { ConversationPreview } from "./preview.js";
import { readProfile, saveProfile } from "./profile.js";

type RowsRevision = { logEpoch: string; revision: number };
const sessionError = (error: unknown) =>
  record(error) && typeof error.code === "string" ? error.code : undefined;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const statusNames: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
  needs_attention: "等你处理",
};
export class Assistant {
  private readonly viewers = new Set<ViewInstance>();
  private readonly rows = new ConversationPreview();
  private readonly subscriptions: Disposable[] = [];
  private readonly brainSubscriptions: Disposable[] = [];
  private listSubscription?: Disposable;
  private pairWatcher?: FSWatcher;
  private serial: Promise<unknown> = Promise.resolve();
  private indexChanges = 0;
  private savedIndexChanges = 0;
  private readonly writer = createCheckpointWriter(async () => {
    const changes = this.indexChanges;
    await saveState(this.ctx.extension.dataPath, this.state, changes !== this.savedIndexChanges);
    this.savedIndexChanges = changes;
  });
  private rowUpdates: Promise<void> = Promise.resolve();
  private disposed = false;
  private granted = false;
  private error = "";
  private locale = "zh-CN";
  private model = "";
  private automatic = false;
  private initialized = false;
  private models: ExtensionModel[] = [];
  private interactions: SessionInteractionsEvent["interactions"] = [];
  private tracker?: OperationTracker;
  private companions?: ReturnType<typeof followCompanions>;
  private brainWatched: string | null = null;
  private unconfirmedBrain: string | null = null;
  private scanHistory?: (event?: RowsRevision) => void;
  private historyGeneration = 0;
  readonly uri: string;
  constructor(
    private ctx: ExtensionContext,
    private state: AssistantState,
    private readonly onUpdate?: () => void,
  ) {
    this.uri = "ui://" + ctx.extension.id + "/state";
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.serial.then(() => {
      if (this.disposed) throw new Error("Zbot is closed");
      return work();
    });
    this.serial = result.catch(() => {});
    return result;
  }
  private save = (indexChanged = false) => {
    if (indexChanged) this.indexChanges++;
    return this.writer.save();
  };
  private signal?: ReturnType<typeof setImmediate>;
  private changed = () => {
    if (this.disposed || this.signal) return;
    this.signal = setImmediate(() => {
      this.signal = undefined;
      if (this.disposed) return;
      for (const view of this.viewers) view.notify(this.uri);
      this.onUpdate?.();
    });
    this.signal.unref();
  };
  private problem = (error: unknown) => {
    if (this.disposed) return;
    const code = sessionError(error);
    if (code === "not-granted" || code === "not-declared") {
      this.detach();
      this.granted = false;
    }
    this.error = code === "not-granted" ? "" : errorText(error);
    this.changed();
  };
  async start() {
    this.subscriptions.push(
      this.ctx.settings.onDidChange((s) => this.setPreferences(s.values)),
      this.ctx.env.onDidChange((e) => {
        this.locale = e.locale;
        this.changed();
      }),
    );
    const settings = await this.ctx.settings.get();
    this.setPreferences(settings.values);
    this.locale = (await this.ctx.env.get()).locale;
    this.initialized = true;
    await this.authorize(false);
  }
  private setPreferences(values: Record<string, unknown>) {
    const previous = this.automatic;
    const previousModel = this.model;
    this.automatic = values.auto_report === true;
    this.model = typeof values.chat_model === "string" ? values.chat_model : "";
    if (previous !== this.automatic) this.tracker?.settingsChanged();
    if (
      previousModel !== this.model &&
      this.automatic &&
      this.state.reports.some((batch) => batch.rejected && batch.attempt === "not-sent")
    )
      void this.tracker?.flushReport().catch(this.problem);
    this.changed();
  }
  async automationOverview() {
    if (!this.granted) throw new Error("请先授予 Zbot 会话权限。");
    return this.ctx.sessions.zbotOverview();
  }
  async profile() {
    if (!this.granted) throw new Error("请先授予 Zbot 会话权限。");
    return readProfile(this.ctx.extension.dataPath);
  }
  async privateChannelModel(brain: string) {
    if (!this.granted || !brain || brain !== this.state.brainId)
      throw new Error("请在桌面重新确认助理授权与私聊绑定。");
    await this.ctx.sessions.readSession({ sessionId: brain, view: "summary" });
    if (!this.model) return null;
    const model = this.models.find(
      (entry) => entry.providerId + "/" + entry.modelId === this.model,
    );
    if (!model) throw new Error("助理模型已不可用，请在 Zbot 设置中重新选择。");
    return { providerId: model.providerId, modelId: model.modelId };
  }
  updateProfile(revision: string, value: unknown) {
    return this.enqueue(async () => {
      if (!this.granted) throw new Error("请先授予 Zbot 会话权限。");
      const saved = await saveProfile(this.ctx.extension.dataPath, revision, value);
      this.changed();
      return saved;
    });
  }
  preferences(model?: string, automatic?: boolean) {
    return this.enqueue(async () => {
      if (!this.granted) throw new Error("Grant session access first");
      if (model) this.models = await this.ctx.models.list();
      if (model && !this.models.some((m) => m.providerId + "/" + m.modelId === model))
        throw new Error("Model unavailable");
      await this.ctx.settings.update({
        values: {
          ...(model === undefined ? {} : { chat_model: model }),
          ...(automatic === undefined ? {} : { auto_report: automatic }),
        },
      });
      this.setPreferences((await this.ctx.settings.get()).values);
    });
  }
  authorize(ask: boolean) {
    return this.enqueue(async () => {
      if (ask) await this.ctx.grants.request();
      try {
        // read 不一定代表 write；实际写操作仍由网关二次校验。
        await this.ctx.sessions.listProjects({});
      } catch (error) {
        this.problem(error);
        return;
      }
      if (this.disposed) return;
      this.granted = true;
      this.error = "";
      if (!this.tracker) {
        this.tracker = new OperationTracker(this.ctx, this.state, {
          save: this.save,
          changed: this.changed,
          enabled: () => this.granted && !this.disposed,
          autoReport: () => this.automatic,
          model: () => this.model,
          notify: (item) => this.notify(item),
          error: this.problem,
        });
        this.companions=followCompanions(this.ctx,this.state,{changed:this.changed,save:this.save,automatic:()=>this.automatic,report:()=>this.tracker?.scheduleReport(),locale:()=>this.locale,error:this.problem});
        this.listSubscription = this.ctx.sessions.onDidChangeList((event) => {
          this.companions?.changed();
          this.tracker?.refresh();
          const brain = this.state.brainId;
          if (
            brain &&
            (this.unconfirmedBrain === brain ||
              (event.kind === "delta" &&
                event.removed.some(
                  (ref) => ref.sessionId === brain && (ref.sourceServerId ?? "local") === "local",
                )))
          ) {
            void this.enqueue(() => this.checkMissingBrain(brain)).catch(this.problem);
          } else if (brain && !this.brainWatched && event.kind === "delta") {
            void this.authorize(false).catch(this.problem);
          }
        }, this.problem);
        this.pairWatcher = watch(
          this.ctx.extension.dataPath,
          { persistent: false },
          (_event, file) => {
            if (file === "feishu-request.json") this.changed();
          },
        );
        this.pairWatcher.on("error", this.problem);
      }
      this.models = await this.ctx.models.list();
      if (this.state.brainId) {
        try {
          await this.ctx.sessions.readSession({
            sessionId: this.state.brainId,
            view: "summary",
          });
          this.watchBrain(this.state.brainId);
        } catch (error) {
          if (sessionError(error) === "forbidden")
            await this.checkMissingBrain(this.state.brainId, error);
          else throw error;
        }
      }
      this.tracker?.refresh();
      this.changed();
    });
  }
  private async checkMissingBrain(brain: string, cause?: unknown) {
    const active = () => this.granted && !this.disposed && this.state.brainId === brain;
    const presence = await assistantPresence(this.ctx.sessions, brain, active);
    if (!active()) return;
    const message = "本机会话目录暂不可用，恢复后可重新核对。";
    this.unconfirmedBrain = presence === "unavailable" ? brain : null;
    if (this.error === message && presence !== "unavailable") this.error = "";
    if (presence === "missing") await this.forgetBrain();
    else if (presence === "unavailable") this.problem(new Error(message));
    else if (cause) this.problem(cause);
    else {
      if (!this.brainWatched) this.watchBrain(brain);
      this.changed();
    }
  }
  private async forgetBrain() {
    this.stopBrain();
    this.rows.clear();
    this.interactions = [];
    resetBrainState(this.state);
    this.tracker?.rebuildIndex();
    await this.save(true);
    this.changed();
  }
  private async notify(item: WorkItem) {
    this.ctx.slots.update("home", { badge: this.viewers.size ? null : "dot" });
    const label = this.locale.startsWith("zh")
      ? statusNames[item.status]
      : item.status.replaceAll("_", " ");
    await this.ctx.notifications.show({
      title: label ?? item.status,
      body: item.title.slice(0, 220) || "Zbot",
      target: { view: "home", anchor: inputDigest(item.key) },
    });
  }
  opened(view: ViewInstance) {
    this.viewers.add(view);
    this.ctx.slots.update("home", { badge: null });
    view.onDidClose(() => this.viewers.delete(view));
  }
  private stopBrain() {
    this.scanHistory = undefined;
    this.historyGeneration++;
    this.brainWatched = null;
    for (const sub of this.brainSubscriptions.splice(0)) sub.dispose();
  }
  private detach() {
    this.companions?.dispose();
    this.companions=undefined;
    this.listSubscription?.dispose();
    this.listSubscription = undefined;
    this.pairWatcher?.close();
    this.pairWatcher = undefined;
    this.stopBrain();
    this.tracker?.dispose();
    this.tracker = undefined;
    this.rows.clear();
    this.interactions = [];
  }
  private watchBrain(id: string) {
    if (this.brainWatched === id) {
      this.scanHistory?.();
      return;
    }
    this.stopBrain();
    this.brainWatched = id;
    const generation = this.historyGeneration;
    const alive = () =>
      !this.disposed &&
      this.granted &&
      id === this.brainWatched &&
      generation === this.historyGeneration;
    const error = (err: unknown) => {
      if (!alive()) return;
      if (sessionError(err) === "forbidden") {
        void this.enqueue(async () => {
          if (alive()) await this.checkMissingBrain(id, err);
        }).catch(this.problem);
      } else this.problem(err);
    };
    this.scanHistory = this.historyScanner(id, alive);
    this.brainSubscriptions.push(
      this.ctx.sessions.onDidChangeRows(
        { sessionId: id },
        (event) => {
          if (!alive()) return;
          this.rowUpdates = this.rowUpdates
            .then(async () => {
              if (alive()) await this.acceptRows(event, id, alive);
            })
            .catch(error);
        },
        error,
      ),
      this.ctx.sessions.onDidChangeInteractions(
        { sessionId: id },
        (event) => {
          if (alive()) {
            this.interactions = event.interactions;
            this.changed();
          }
        },
        error,
      ),
    );
    this.scanHistory();
  }
  private automaticTurns(
    rows: ReadonlyArray<{ kind: string; turnId: string; sourceCommandId?: string }>,
  ) {
    return new Set(
      rows
        .filter(
          (row) => row.kind === "turnHeader" && this.tracker?.isReportCommand(row.sourceCommandId),
        )
        .map((row) => row.turnId),
    );
  }
  private historyScanner(id: string, alive: () => boolean) {
    let scanning = false,
      rescan = false;
    let completed: RowsRevision | undefined;
    let requested: RowsRevision | undefined;
    const covers = (page?: RowsRevision, event?: RowsRevision) =>
      !!page && !!event && page.logEpoch === event.logEpoch && page.revision >= event.revision;
    return (event?: RowsRevision) => {
      if (covers(completed, event) || (!event && scanning)) return;
      requested = event;
      rescan = true;
      if (scanning) return;
      scanning = true;
      void (async () => {
        try {
          while (rescan && alive()) {
            rescan = false;
            let before: number | undefined;
            let first: RowsRevision | undefined;
            let changedEpoch = false;
            // 重启和 epoch 换代可能丢掉长历史中的工具行。按页回到起点，操作键幂等。
            do {
              const page = await this.ctx.sessions.readRows({
                sessionId: id,
                limit: 200,
                ...(before === undefined ? {} : { beforeRowId: before }),
              });
              if (!alive()) return;
              if (first && page.logEpoch !== first.logEpoch) {
                changedEpoch = true;
                break;
              }
              first ??= { logEpoch: page.logEpoch, revision: page.revision };
              const checkpoint = this.state.history;
              if (
                !this.state.reports.length &&
                before === undefined &&
                checkpoint?.brainId === id &&
                checkpoint.logEpoch === page.logEpoch &&
                checkpoint.revision === page.revision
              )
                break;
              const known = this.automaticTurns([...this.rows.ordered(), ...page.rows]);
              if (this.tracker?.ingest(page.rows, id, known)) {
                await this.save(true);
                this.changed();
                this.tracker?.refresh();
              }
              const next = page.rows[0]?.rowId;
              if (!page.hasMore) break;
              if (next === undefined || (before !== undefined && next >= before))
                throw new Error("会话历史分页未前进，请重新载入助理以核对委托。");
              before = next;
            } while (alive());
            if (changedEpoch) rescan = true;
            else {
              completed = first;
              if (
                first &&
                alive() &&
                (this.state.history?.logEpoch !== first.logEpoch ||
                  this.state.history.revision !== first.revision ||
                  this.state.history.brainId !== id)
              ) {
                this.state.history = { brainId: id, ...first };
                await this.save();
              }
              if (covers(completed, requested)) rescan = false;
            }
          }
        } catch (err) {
          if (alive()) this.problem(err);
        } finally {
          scanning = false;
        }
      })();
    };
  }
  private async acceptRows(event: SessionRowsEvent, id: string, alive: () => boolean) {
    if (event.kind === "stale") {
      const page = await this.ctx.sessions.readRows({
        sessionId: id,
        limit: 200,
      });
      if (alive())
        await this.acceptRows(
          {
            kind: "reset",
            rows: page.rows,
            logEpoch: page.logEpoch,
            revision: page.revision,
          },
          id,
          alive,
        );
      return;
    }
    const incoming = event.kind === "rows" ? event.upserted : event.rows;
    if (event.kind === "reset") {
      this.rows.clear();
      this.scanHistory?.(event);
    }
    const known = this.automaticTurns([...this.rows.ordered(), ...incoming]);
    const added = this.tracker?.ingest(incoming, id, known);
    this.rows.update(incoming);
    if (added) {
      await this.save(true);
      if (alive()) this.tracker?.refresh();
    }
    this.changed();
  }
  private async finishInput(receipt: InputReceipt) {
    const inputs = this.state.pendingInputs;
    const pending = inputs.find((input) => input.requestId === receipt.requestId);
    if (pending) {
      if (!pending.brainId && receipt.brainId && !this.state.brainId) {
        this.state.brainId = receipt.brainId;
        this.watchBrain(receipt.brainId);
      }
      this.state.pendingInputs = inputs.filter((input) => input !== pending);
      try {
        await this.save();
      } catch (error) {
        this.state.pendingInputs = inputs;
        throw error;
      }
      this.changed();
    }
    return {
      accepted: receipt.accepted,
      requestId: receipt.requestId,
      brainId: receipt.brainId,
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    };
  }
  send(text: string, retry = false, clientId?: string, revisionOf?: string) {
    return this.enqueue(async () => {
      if (!this.granted) throw new Error("Grant session access first");
      const prompt = text.trim(),
        inputs = this.state.pendingInputs;
      if (retry && clientId === undefined && inputs.length > 1)
        throw new Error(
          "请指定要核对的请求 ID：" + inputs.map((input) => input.requestId).join(", "),
        );
      const requestId =
        clientId === undefined
          ? retry
            ? inputs[0]?.requestId
            : randomUUID()
          : requestIdentity(clientId);
      if (!requestId) throw new Error("没有待核对的输入。");
      // 可确定未提交的冲突应释放入口草稿。只有接纳结果未知才保留这次重试。
      const decline = (reason: string) => ({
        accepted: false,
        brainId: this.state.brainId,
        requestId,
        reason,
      });
      const receipt = await readReceipt(this.ctx.extension.dataPath, requestId);
      if (receipt) {
        if ((!retry || revisionOf !== undefined) && revisionOf !== receipt.revisionOf)
          return decline("这个请求已用于其他委托。");
        if (prompt && receipt.digest !== inputDigest(prompt))
          return decline("请求 ID 已用于其他正文。");
        return this.finishInput(receipt);
      }
      // 首发确定助理身份。此后每条输入独立持久化，其他项目的返工不占住入口。
      const pending = !this.state.brainId ? inputs[0] : undefined;
      if (pending && pending.requestId !== requestId) {
        const settled = await readReceipt(this.ctx.extension.dataPath, pending.requestId);
        if (!settled) return decline("请先核对上一条输入：" + pending.requestId);
        await this.finishInput(settled);
      }
      const existing = this.state.pendingInputs.find((input) => input.requestId === requestId);
      if (existing && (!retry || revisionOf !== undefined) && existing.revisionOf !== revisionOf)
        return decline("这个请求已用于其他委托。");
      if (existing && prompt && prompt !== existing.text)
        return decline("请求 ID 已用于其他正文。");
      if (!existing && (!prompt || prompt.length > 16000))
        throw new Error(
          retry
            ? "找不到这次请求的回执，请用原 ID 和正文重试。"
            : "Enter a message of up to 16000 characters",
        );
      if (!existing && revisionOf !== undefined) {
        const priorRevision = this.state.pendingInputs.find(
          (input) => input.revisionOf === revisionOf,
        );
        if (priorRevision) return decline("请先核对这次交付的返工请求：" + priorRevision.requestId);
        if (!this.tracker?.canRevise(revisionOf)) return decline("请选择已完成的委托。");
      }
      const intent: SendIntent = existing ?? {
        requestId,
        text: prompt,
        model: this.model,
        brainId: this.state.brainId,
        ...(revisionOf !== undefined
          ? { revisionOf, revisionPrompt: this.tracker!.revisionPrompt(revisionOf, prompt) }
          : {}),
      };
      if (!existing) this.state.pendingInputs.push(intent);
      await this.save();
      this.changed();
      let outcome: { accepted: boolean; brainId: string | null; reason?: string };
      try {
        outcome = await this.submitIntent(intent);
      } catch (error) {
        const code = sessionError(error);
        if (code === "forbidden" && intent.brainId && !intent.revisionOf)
          await this.checkMissingBrain(intent.brainId, error);
        this.problem(error);
        if (!["invalid-input", "not-granted", "not-declared", "forbidden"].includes(code ?? ""))
          throw error;
        outcome = { accepted: false, brainId: intent.brainId, reason: errorText(error) };
      }
      const settled = {
        requestId,
        digest: inputDigest(intent.text),
        revisionOf: intent.revisionOf,
        ...outcome,
      };
      // 接纳到入口收到回执之间可能断线。先发布可重读的终态，再清理原派单意图。
      await storeReceipt(this.ctx.extension.dataPath, settled);
      if (outcome.accepted) this.error = "";
      return this.finishInput(settled);
    });
  }
  private async submitIntent(intent: SendIntent) {
    if (intent.revisionOf !== undefined) {
      if (
        !this.tracker ||
        !intent.revisionPrompt ||
        !intent.brainId ||
        intent.brainId !== this.state.brainId
      )
        return { accepted: false, brainId: intent.brainId, reason: "请重新选择原委托。" };
      return {
        ...(await this.tracker.revise(
          intent.revisionOf,
          intent.text,
          intent.revisionPrompt,
          intent.requestId,
        )),
        brainId: intent.brainId,
      };
    }
    return submitAssistantInput(this.ctx, intent);
  }
  async open(id: string) {
    if (!this.granted || !sessionId(id)) throw new Error("Task is unavailable");
    const opened = await this.ctx.sessions.openSession({ sessionId: id });
    if (opened.status !== "opened") throw new Error((this.locale.startsWith("zh") ? "无法打开原会话" : "Could not open the original chat") + (opened.reason ? " · " + opened.reason : ""));
    return opened;
  }
  async chats(query = "", cursor?: string) {
    if (!this.granted) throw new Error("请先授予 Zbot 会话权限。");
    const page = await this.ctx.sessions.listSessions({
      query,
      cursor,
      archived: "include",
      limit: 40,
    });
    return {
      sessions: page.sessions
        .filter((chat) => chat.availableActions.includes("sendToSession"))
        .map(({ session, title }) => ({
          sessionId: session.sessionId,
          title: title || session.sessionId,
          workspace: session.workspacePath,
        })),
      nextCursor: page.nextCursor,
    };
  }
  async questions(sessionId: string) {
    if (!this.granted) throw new Error("请先授予 Zbot 会话权限。");
    return this.ctx.sessions.readUserQuestions({ sessionId });
  }
  async answerQuestion(
    sessionId: string,
    interactionId: string,
    answers: Record<string, string[]>,
  ) {
    if (!this.granted) throw new Error("请先授予 Zbot 会话权限。");
    return this.ctx.sessions.answerUserQuestion({ sessionId, interactionId, answers });
  }
  async delivery(key: string, offset?: number) {
    if (!this.granted || !this.tracker) throw new Error("请先授予 Zbot 会话权限。");
    return { delivery: (await this.tracker.delivery(key, offset)) ?? null };
  }
  resolveReport(requestId: string, action: "resend" | "discard") {
    return this.enqueue(async () => {
      if (!this.granted || !this.tracker) throw new Error("请先授予 Zbot 会话权限。");
      await this.tracker.resolveReport(requestId, action);
      return { ok: true };
    });
  }
  async answer(id: string, option: string, answers?: Record<string, string>) {
    if (!this.granted || !this.state.brainId) throw new Error("Assistant unavailable");
    const interaction = this.interactions.find((i) => i.interactionId === id);
    if (!interaction) throw new Error("This request has ended");
    const payload = interaction.payload;
    if (payload.kind === "permission" && payload.options.some((o) => o.optionId === option)) {
      return this.ctx.sessions.resolveInteraction({
        sessionId: this.state.brainId,
        interactionId: id,
        answer: { optionId: option },
      });
    }
    if (
      payload.kind === "userInput" &&
      payload.questions?.length &&
      answers &&
      payload.questions.every(
        (q) => typeof answers[q.question] === "string" && answers[q.question]!.trim(),
      )
    ) {
      const ordered = payload.questions.map((q) => answers[q.question]!.trim());
      const content = {
        answers,
        ...Object.fromEntries(ordered.map((answer, index) => ["answer_" + index, answer])),
        ...(ordered.length === 1 ? { answer: ordered[0] } : {}),
      };
      return this.ctx.sessions.resolveInteraction({
        sessionId: this.state.brainId,
        interactionId: id,
        answer: { action: "accept", content },
      });
    }
    throw new Error("Open the original request to answer");
  }
  async snapshot(anchor?: string) {
    const brain = this.state.brainId;
    const focus = this.tracker?.focusedItem(anchor);
    const rows = this.rows.ordered();
    const automaticTurns = this.automaticTurns(rows);
    const pair =
      this.granted && brain ? await readMirrorRequest(this.ctx.extension.dataPath, brain) : null;
    return {
      ready: this.initialized,
      granted: this.granted,
      error: this.error,
      locale: this.locale,
      brainId: this.granted ? brain : null,
      pending: this.granted ? (this.state.pendingInputs[0]?.text ?? null) : null,
      pendingRequests: this.granted
        ? this.state.pendingInputs.map(({ requestId, text, revisionOf }) => ({
            requestId,
            text,
            revisionOf,
          }))
        : [],
      autoReport: this.automatic,
      reportBlocked:
        this.granted &&
        this.state.reports.some(
          (batch) => batch.attempt === "not-sent" && batch.rejected && batch.model === this.model,
        ),
      pendingReports: this.granted ? (this.tracker?.pendingReports() ?? []) : [],
      model: this.model,
      models: this.granted ? this.models : [],
      pair: pair ? { nonce: pair.nonce, label: pair.label } : null,
      messages: this.granted
        ? rows.flatMap((row) =>
            row.kind === "userInput" || row.kind === "assistantText"
              ? [
                  {
                    id: row.rowId,
                    role: row.kind === "userInput" ? "user" : "assistant",
                    text:
                      row.kind === "userInput" &&
                      (automaticTurns.has(row.turnId) ||
                        this.tracker?.isReportCommand(row.sourceCommandId))
                        ? this.locale.startsWith("zh")
                          ? "委托进展"
                          : "Assignment update"
                        : row.text,
                  },
                ]
              : [],
          )
        : [],
      companions:this.granted?this.companions?.snapshot(anchor):undefined,
      items: this.granted
        ? (this.tracker?.recentItems(anchor) ?? []).map((i) => ({
            key: i.key,
            title: i.title,
            status: i.status,
            sessionId: i.operation?.sessionId,
            delivery: i.delivery,
            revisionOf: i.revisionOf,
            observationUnavailable: i.observationUnavailable,
            deliveryPending: i.deliveryPending,
            focused: focus === i || undefined,
          }))
        : [],
      interactions: this.granted
        ? this.interactions.map(({ interactionId, payload }) => ({
            id: interactionId,
            kind: payload.kind,
            text:
              payload.kind === "permission"
                ? payload.summary
                : payload.kind === "userInput"
                  ? payload.prompt
                  : "",
            options: payload.kind === "permission" ? payload.options : [],
            questions:
              payload.kind === "userInput" && !payload.sensitive ? payload.questions : undefined,
          }))
        : [],
    };
  }
  async pair(nonce: string) {
    if (!this.granted || !this.state.brainId) throw new Error("Assistant unavailable");
    await acceptMirror(this.ctx.extension.dataPath, this.state.brainId, nonce);
    this.changed();
  }
  fail(error: unknown) {
    this.problem(error);
  }
  async dispose() {
    this.disposed = true;
    clearImmediate(this.signal);
    this.detach();
    for (const s of this.subscriptions.splice(0)) s.dispose();
    this.viewers.clear();
    await this.serial;
    await this.writer.idle();
  }
}

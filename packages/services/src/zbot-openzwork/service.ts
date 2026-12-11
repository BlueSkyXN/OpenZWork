import type { ModelSelectionView } from "@zcode/provider";
import { dirname } from "node:path";
import { lockCompanion } from "#src/zbot-openzwork/companion-workspace.js";
import { toAppRef, toRef } from "#src/zbot-openzwork/session-refs.js";
import { CORE_SOUL, soulRevision } from "#src/zbot-openzwork/soul.js";
import { Emitter, type Event } from "@zcode/rpc";
import { resolveWorkspaceKey, type ModelSelection } from "@zcode/shared";
import {
  SessionControlError,
  type AppSessionRef,
  type AppTrustedContext,
  type CreateSessionResult,
  type SendToSessionResult,
} from "@zcode/session-control/contracts";
import type { AppControlServiceHandle } from "#src/app-control/contract.js";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import {
  ZBOT_OPEN_STATUSES,
  ZBOT_PLUGIN_ID,
  type IZbotService,
  type ZbotCore,
  type ZbotModelSettings,
  type ZbotModelSettingsSaveInput,
  type ZbotOverview,
  type ZbotSoul,
  type ZbotSoulSaveInput,
  type ZbotSoulSaveResult,
  type ZbotRevisionInput,
  type ZbotRevisionResult,
  type ZbotStartInput,
  type ZbotStartResult,
  type ZbotSessionRef,
} from "#src/zbot-openzwork/contract.js";
import {
  auxiliaryOverride,
  effectiveChatModel,
  sameSelection,
  zbotModelSettingsSchema,
} from "#src/zbot-openzwork/models.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";
import { bindZbotReportSender, ZbotReportDelivery } from "#src/zbot-openzwork/report-delivery.js";
import { createZbotDelegationTracker, delegatedAttention } from "#src/zbot-openzwork/tracking.js";

/** 面板一次展示的已结束委托条数；存储另有上限。 */
const OVERVIEW_SETTLED = 50;
const OVERVIEW_WAIT_MS = 300;
const POLL_MS = 30_000;
const TITLE_LIMIT = 80;

export interface ZbotPluginState {
  enabled: boolean;
  /** 插件包目录，岗位模板从这里读取。 */
  rootPath?: string;
}

export interface ZbotWorkspacePort {
  /** 建立专属工作区与助理标记，并在缺少时写入岗位模板；返回规范化后的目录。 */
  prepare(
    path: string,
    templateRoot: string | undefined,
    assistantId: string,
    sessionId?: string,
  ): Promise<string>;
  /** SOUL.md 不存在时写入初始内容，已有时保留。 */
  ensureSoul(workspacePath: string, initial: string): Promise<void>;
  /** 读取 SOUL.md；不存在时为空字符串。 */
  readSoul(workspacePath: string): Promise<string>;
  /** 整份写入 SOUL.md（先写临时文件再改名，Hook 读到的总是完整文件）。 */
  writeSoul(workspacePath: string, content: string): Promise<void>;
}

export interface ZbotProjectPort {
  /** 按目录查找或新建项目，返回项目 ID。项目库是唯一事实源。 */
  ensure(workspacePath: string, name: string, dedicated?: boolean): Promise<string>;
}

export interface ZbotServiceDeps {
  store: () => Promise<ZbotStore>;
  scheduleUsageChanged?: Event<void>;
  /** fresh 时跳过短期缓存，用于本人打开面板等需要当前启用状态的读取。 */
  plugin: (options?: { fresh?: boolean }) => Promise<ZbotPluginState>;
  /** 写入随包插件的用户级启用状态；完成后 plugin() 读到新状态。 */
  setPluginEnabled: (enabled: boolean) => Promise<void>;
  appControl: () => AppControlServiceHandle | undefined;
  workspace: ZbotWorkspacePort;
  projects: ZbotProjectPort;
  /** 读取对应命令回合的最终正文；读不到时返回 undefined。 */
  readCommandReply: (
    target: ZbotSessionRef,
    commandId: string,
    epoch: string,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  coreWorkspacePath: string;
  /** 模型候选与桌面默认模型（preferredSelection）；变化时重新计算助理的对话模型。 */
  models: { getView(): Promise<ModelSelectionView>; onDidChange: Event<ModelSelectionView> };
  /** 切换已加载会话的模型；会话未加载或切换失败时抛错。 */
  applySessionModel: (session: ZbotSessionRef, selection: ModelSelection) => Promise<void>;
  logger: Pick<ServiceLogger, "info" | "warn" | "debug">;
  now?: () => number;
  pollMs?: number;
}

export interface ZbotCommandEvent {
  context: AppTrustedContext;
  kind: "create" | "send";
  prompt: string;
  result: CreateSessionResult<AppSessionRef> | SendToSessionResult<AppSessionRef>;
}

/** 普通会话使用的全局后台模型；null 表示会话模型。 */
export interface ZbotGlobalAuxiliaryModels {
  memory: ModelSelection | null;
  compaction: ModelSelection | null;
}

export interface ZbotRuntimePreferences {
  auxiliaryModels?: ZbotGlobalAuxiliaryModels;
  assignedModel?: ModelSelection;
}

/** 写命令的目标会话；新建和分叉省略。 */
export interface ZbotCommandTarget {
  sessionId: string;
  sourceServerId?: string;
}

export interface ZbotServiceInstance extends IZbotService {
  /** AppControl 已就绪时恢复持久化的跟进与汇报，即使此时还没有打开面板。 */
  resume(): Promise<void>;
  /** 会话写命令提交前调用；Zbot 启用时名册中小 bot 只能操作它自己的会话，新建和分叉都拒绝。 */
  admitCommand(context: AppTrustedContext, target?: ZbotCommandTarget): Promise<void>;
  /** AppControl 接纳会话写命令后调用；只记录名册中会话发出的、已接纳或接纳未知的命令。 */
  recordCommand(event: ZbotCommandEvent): Promise<void>;
  /**
   * 会话加载时的运行时偏好：助理工作区的会话叠加助理的后台模型；助理会话还没收到当前对话模型时
   * 一并交出并记为已交出。不属于助理时返回空对象。
   */
  runtimePreferences(
    target: { workspacePath: string; sessionId: string },
    global: ZbotGlobalAuxiliaryModels,
  ): Promise<ZbotRuntimePreferences>;
  dispose(): void;
}

function titleOf(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
}

export function createZbotService(deps: ZbotServiceDeps): ZbotServiceInstance {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? POLL_MS;
  const changed = new Emitter<void>();
  const scheduleChanges = deps.scheduleUsageChanged?.(() => changed.fire());
  const lifetime = new AbortController();
  let generation = 0;

  let knownEnabled: boolean | undefined;
  let pluginRead = 0;
  let appliedPluginRead = 0;
  let overviewPluginRead: Promise<boolean> | undefined;
  let overviewStore: ZbotStore | undefined;
  let otherAttention: ZbotOverview["attention"] = [];
  type OverviewProbe = { done: Promise<void>; shown: Set<string> };
  let activeOverview: OverviewProbe | undefined;
  let queuedOverview: { probe: OverviewProbe; start: () => void } | undefined;

  function clearOverviewProbes() {
    const pending = queuedOverview;
    activeOverview = undefined;
    queuedOverview = undefined;
    pending?.start();
  }

  const assertCurrent = (gen = generation) => {
    if (lifetime.signal.aborted || gen !== generation)
      throw new SessionControlError("cancelled", "Zbot service generation changed");
  };

  async function client(write: boolean, signal: AbortSignal = lifetime.signal) {
    const handle = deps.appControl();
    if (!handle) throw new SessionControlError("unavailable", "Session control is unavailable");
    const gen = generation;
    const context = await handle.service.bindClient({
      kind: "client",
      clientId: `extension:${ZBOT_PLUGIN_ID}`,
      connectionId: `zbot:${gen}`,
      sourceServerId: handle.sourceServerId,
      ...(write ? { inputSource: { kind: "extension" as const, pluginId: ZBOT_PLUGIN_ID } } : {}),
      signal,
      assertCurrent: () => assertCurrent(gen),
    });
    return { handle, context };
  }

  function applyEnabled(value: boolean, order: number) {
    if (order < appliedPluginRead || lifetime.signal.aborted) return;
    appliedPluginRead = order;
    if (knownEnabled !== value) overviewPluginRead = undefined;
    if (knownEnabled && !value) {
      // 停用与重新开启之间的回执属于旧代际；先撤销它的查询、休眠和回流提交资格。
      generation++;
      tracker.dispose();
      reports.dispose();
      reports = createReports();
      tracker = createTracker();
      otherAttention = [];
      clearOverviewProbes();
    }
    knownEnabled = value;
  }

  async function enabled(fresh = false): Promise<boolean> {
    const order = ++pluginRead;
    try {
      const value = (await deps.plugin(fresh ? { fresh } : undefined)).enabled;
      applyEnabled(value, order);
    } catch (error) {
      applyEnabled(false, order);
      deps.logger.warn(undefined, `zbot plugin state unavailable (${(error as Error).name})`);
    }
    // 迟到的错误也受读取顺序约束，调用方使用 Host 已采纳的开关状态。
    return !lifetime.signal.aborted && knownEnabled === true;
  }

  function readOverviewPlugin(): Promise<boolean> {
    if (!overviewPluginRead) {
      // 面板、设置和侧栏可能同时刷新，只共享仍在途的总览查询。
      const read = enabled(true).finally(() => {
        if (overviewPluginRead === read) overviewPluginRead = undefined;
      });
      overviewPluginRead = read;
    }
    return overviewPluginRead;
  }

  const createReports = () =>
    new ZbotReportDelivery({
      store: deps.store,
      enabled: () => enabled(true),
      now,
      changed: () => changed.fire(),
      warn: (error) =>
        deps.logger.warn(undefined, `zbot report deferred (${(error as Error).name})`),
      sender: async (signal) => {
        const { handle, context } = await client(true, signal);
        return bindZbotReportSender(handle, context);
      },
    });

  let reports = createReports();

  /** 核心会话确认删除时返回 true；查询失败或来源不可用不算删除。 */
  async function coreMissing(session: ZbotSessionRef): Promise<boolean> {
    try {
      const { handle, context } = await client(false);
      await handle.service.control.readSession(context, {
        session: toAppRef(session),
        view: "summary",
      });
      return false;
    } catch (error) {
      return error instanceof SessionControlError && error.code === "forbidden";
    }
  }

  /** 核心会话确认删除时释放绑定，下一条消息重新创建。 */
  async function verifyCore(store: ZbotStore): Promise<void> {
    const core = store.getAssistant("core");
    if (!core?.session || !(await coreMissing(core.session))) return;
    assertCurrent();
    store.releaseSession("core", core.session.sessionId, now());
    deps.logger.info(undefined, "zbot core session released: original session deleted");
  }

  /** 目录、标记与项目每个进程只准备一次；显式打开 Zbot 时重新准备（目录可能被删）。 */
  let prepared: Promise<{ workspacePath: string; projectId: string }> | undefined;
  async function prepareCore(store: ZbotStore, refresh: boolean) {
    if (refresh || !prepared)
      prepared = (async () => {
        const plugin = await deps.plugin();
        const workspacePath = await deps.workspace.prepare(
          deps.coreWorkspacePath,
          plugin.rootPath,
          "core",
        );
        const projectId = await deps.projects.ensure(workspacePath, "Zbot");
        assertCurrent();
        store.saveCore({ workspacePath, projectId, now: now() });
        await deps.workspace.ensureSoul(workspacePath, CORE_SOUL);
        return { workspacePath, projectId };
      })();
    try {
      return await prepared;
    } catch (error) {
      prepared = undefined;
      throw error;
    }
  }

  async function ensureCore(store: ZbotStore, refresh = false): Promise<ZbotCore> {
    const { workspacePath, projectId } = await prepareCore(store, refresh);
    assertCurrent();
    await verifyCore(store).catch((error) =>
      deps.logger.warn(undefined, `zbot core verification skipped (${(error as Error).name})`),
    );
    assertCurrent();
    const core = store.getAssistant("core")!;
    return { workspacePath, projectId, ...(core.session ? { session: core.session } : {}) };
  }

  async function readSoul(store: ZbotStore, assistantId: string): Promise<ZbotSoul> {
    const assistant = store.getAssistant(assistantId);
    if (!assistant) throw new SessionControlError("invalid_input", "Assistant not found");
    const name = assistant.kind === "companion" ? assistant.profile.name : "";
    const content = await deps.workspace.readSoul(assistant.workspacePath);
    return { name, content, revision: soulRevision(name, content) };
  }

  const createTracker = () =>
    createZbotDelegationTracker({
      store: deps.store,
      enabled,
      client,
      readCommandReply: deps.readCommandReply,
      logger: deps.logger,
      now,
      pollMs,
      onChanged: () => changed.fire(),
      onReportWake: () => reports.wake(),
    });

  let tracker = createTracker();

  function storedOverview(): ZbotOverview {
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
    const delegated = new Set(attention.map((item) => item.session.sessionId));
    return {
      enabled: true,
      core,
      delegations: [...open, ...overviewStore.recentSettled(OVERVIEW_SETTLED)],
      attention: [
        ...attention,
        ...otherAttention.filter((item) => !delegated.has(item.session.sessionId)),
      ],
    };
  }

  async function refreshLiveOverview(store: ZbotStore, gen: number) {
    assertCurrent(gen);
    if (store.getAssistant("core")) await ensureCore(store);
    assertCurrent(gen);
    await tracker.refreshAttention(store);
    assertCurrent(gen);
    const open = store.openDelegations();
    if (open.length) tracker.ensure();
    if (store.automatic.nextDue() !== undefined) reports.wake();
    const items = await tracker.attentionItems(open);
    assertCurrent(gen);
    otherAttention = items.filter((item) => !item.delegationId);
  }

  function createOverviewProbe(store: ZbotStore, gen: number) {
    let start!: () => void;
    const gate = new Promise<void>((resolve) => {
      start = resolve;
    });
    const probe: OverviewProbe = {
      shown: new Set(),
      done: gate
        .then(() => refreshLiveOverview(store, gen))
        .finally(() => {
          if (activeOverview === probe) {
            const next = queuedOverview;
            queuedOverview = undefined;
            activeOverview = next?.probe;
            next?.start();
          }
          // 慢查询返回后只在任一已展示快照与当前可见内容不同步时唤醒界面，避免纯刷新回环。
          if (probe.shown.size > 0 && !lifetime.signal.aborted && gen === generation) {
            const current = JSON.stringify(storedOverview());
            if ([...probe.shown].some((snapshot) => snapshot !== current)) changed.fire();
          }
        }),
    };
    return { probe, start };
  }

  // 修复原因：已在途的探测可能先于本次审批完成就读过旧状态；新到达的刷新排入下一轮，保证读到调用后的事实。
  function enqueueOverview(store: ZbotStore, gen: number): OverviewProbe {
    if (!activeOverview) {
      const { probe, start } = createOverviewProbe(store, gen);
      activeOverview = probe;
      start();
      return probe;
    }
    queuedOverview ??= createOverviewProbe(store, gen);
    return queuedOverview.probe;
  }

  /**
   * 把对话模型的当前生效值交给助理会话。已交出同一值时不动；会话未加载时 Host 无法切换，
   * 保持待交出，下次加载由运行时偏好带给 CLI。串行执行，避免保存与默认模型变化同时下发。
   */
  let modelSync: Promise<void> = Promise.resolve();
  function syncChatModel(assistantId: string): Promise<void> {
    const run = modelSync.then(async () => {
      if (lifetime.signal.aborted || !(await enabled())) return;
      const store = await deps.store();
      const assistant = store.getAssistant(assistantId);
      if (!assistant?.session) return;
      const effective = effectiveChatModel(
        assistant.models,
        await deps.models.getView(),
        store.getAssistant("core")?.models,
      );
      if (lifetime.signal.aborted || !effective || sameSelection(effective, assistant.chatApplied))
        return;
      try {
        await deps.applySessionModel(assistant.session, effective);
      } catch (error) {
        deps.logger.info(
          undefined,
          `zbot chat model waits for the next session load (${(error as Error).name})`,
        );
        return;
      }
      if (lifetime.signal.aborted) return;
      store.setChatApplied(assistantId, assistant.session.sessionId, effective);
      deps.logger.info(undefined, `zbot chat model applied assistant=${assistantId}`);
    });
    // 设置已经保存；交出失败只影响切换时机，不让保存失败。
    modelSync = run.catch((error) =>
      deps.logger.warn(undefined, `zbot chat model sync skipped (${(error as Error).name})`),
    );
    return modelSync;
  }

  async function resolveRuntimePreferences(
    target: { workspacePath: string; sessionId: string },
    global: ZbotGlobalAuxiliaryModels,
  ): Promise<ZbotRuntimePreferences> {
    if (lifetime.signal.aborted || !(await enabled())) return {};
    const store = await deps.store();
    const assistant = store.findAssistantByWorkspace(target.workspacePath);
    if (!assistant) return {};
    if (assistant.kind === "companion" && assistant.session?.sessionId !== target.sessionId)
      return {};
    const memory = auxiliaryOverride(assistant.models.memory);
    const compaction = auxiliaryOverride(assistant.models.compaction);
    const auxiliaryModels = {
      memory: memory === undefined ? global.memory : memory,
      compaction: compaction === undefined ? global.compaction : compaction,
    };
    if (assistant.session?.sessionId !== target.sessionId) return { auxiliaryModels };
    const assigned = effectiveChatModel(
      assistant.models,
      await deps.models.getView(),
      store.getAssistant("core")?.models,
    );
    if (!assigned || sameSelection(assigned, assistant.chatApplied)) return { auxiliaryModels };
    // 交出即记为已交出：CLI 恢复后切换，失败时保留原模型并记录，不再反复下发同一值。
    store.setChatApplied(assistant.id, target.sessionId, assigned);
    return { auxiliaryModels, assignedModel: assigned };
  }

  const modelSubscription = deps.models.onDidChange(() => {
    if (lifetime.signal.aborted) return;
    void (async () => {
      const store = await deps.store();
      if (lifetime.signal.aborted) return;
      for (const assistant of store.listAssistants())
        if (assistant.session) await syncChatModel(assistant.id);
    })().catch((error) =>
      deps.logger.warn(undefined, `zbot chat model sync skipped (${(error as Error).name})`),
    );
  });

  const api: ZbotServiceInstance = {
    onDidChange: changed.event,

    async resume() {
      if (lifetime.signal.aborted) return;
      const store = await deps.store();
      if (lifetime.signal.aborted) return;
      if (store.openDelegations().length) tracker.ensure();
      if (store.automatic.nextDue() !== undefined) reports.wake();
    },

    async getAutomaticUsage() {
      if (!(await enabled(true)))
        throw new SessionControlError("unavailable", "Zbot is not enabled");
      return (await deps.store()).automatic.usage(now());
    },

    async updateAutomaticSettings(input) {
      if (!(await enabled(true)))
        throw new SessionControlError("unavailable", "Zbot is not enabled");
      const usage = (await deps.store()).automatic.configure(input, now());
      reports.wake();
      changed.fire();
      return usage;
    },

    async setEnabled(value: boolean): Promise<ZbotOverview> {
      await deps.setPluginEnabled(value);
      overviewPluginRead = undefined;
      applyEnabled(value, ++pluginRead);
      changed.fire();
      return api.getOverview();
    },

    async getOverview(): Promise<ZbotOverview> {
      const gen = generation;
      assertCurrent(gen);
      // 关闭 Host 时连仍在等待 CLI 或打开 SQLite 的调用也应立即退出。
      const closed = Promise.withResolvers<never>();
      const onAbort = () =>
        closed.reject(new SessionControlError("cancelled", "Zbot service closed"));
      lifetime.signal.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([readOverviewPlugin(), closed.promise]);
        assertCurrent();
        // 首次从其他窗口读到关闭会推进代际。先返回已采纳的关闭状态，再校验开启期间的旧探测。
        if (!knownEnabled) return { enabled: false, core: null, delegations: [], attention: [] };
        assertCurrent(gen);
        const store = await Promise.race([deps.store(), closed.promise]);
        assertCurrent(gen);
        overviewStore = store;
        const read = enqueueOverview(store, gen);
        const finished = await Promise.race([
          read.done.then(() => true),
          closed.promise,
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), OVERVIEW_WAIT_MS);
          }),
        ]);
        assertCurrent(gen);
        const result = storedOverview();
        if (!finished) read.shown.add(JSON.stringify(result));
        return result;
      } finally {
        clearTimeout(timer);
        lifetime.signal.removeEventListener("abort", onAbort);
      }
    },

    async openCore(): Promise<ZbotCore> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      return ensureCore(await deps.store(), true);
    },

    async startCore(input: ZbotStartInput): Promise<ZbotStartResult> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      const core = await ensureCore(store, true);
      if (core.session) return { creation: "existing", session: core.session };
      const { handle, context } = await client(true);
      // 自定义对话模型直接用于创建，第一轮就按所选模型与档位执行；继承时由 AppControl 取桌面默认模型。
      const view = await deps.models.getView();
      const chat = effectiveChatModel(store.getAssistant("core")!.models, view);
      const custom = chat && !sameSelection(chat, view.preferredSelection) ? chat : undefined;
      const result = await handle.service.control.createSession(context, {
        project: { kind: "app", projectId: core.projectId, sourceServerId: handle.sourceServerId },
        prompt: input.prompt,
        requestId: input.requestId,
        mode: "build",
        ...(custom
          ? {
              model: `${custom.providerId}/${custom.modelId}`,
              ...(custom.options?.reasoningLevel
                ? { reasoningLevel: custom.options.reasoningLevel }
                : {}),
            }
          : {}),
      });
      if (result.creation !== "created" || !result.session)
        return {
          creation: result.creation === "rejected" ? "rejected" : "unknown",
          ...(result.reason ? { reason: result.reason } : {}),
        };
      const session = toRef(result.session, handle.sourceServerId);
      const adopted = store.adoptSession("core", session, now());
      if (chat && adopted.session?.sessionId === session.sessionId)
        store.setChatApplied("core", session.sessionId, chat);
      deps.logger.info(undefined, `zbot core session created session=${session.sessionId}`);
      changed.fire();
      return { creation: "created", session: adopted.session ?? session };
    },

    async getSoul(assistantId: string): Promise<ZbotSoul> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      if (assistantId === "core") await ensureCore(store);
      return readSoul(store, assistantId);
    },

    async saveSoul(input: ZbotSoulSaveInput): Promise<ZbotSoulSaveResult> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      if (input.assistantId === "core") await ensureCore(store);
      const save = async (): Promise<ZbotSoulSaveResult> => {
        const current = await readSoul(store, input.assistantId);
        const assistant = store.getAssistant(input.assistantId)!;
        const name = assistant.kind === "companion" ? (input.name ?? current.name) : "";
        // 长度上限对核心和小 bot 都生效；原来只在小 bot 分支检查，且超长时误报缺名字。
        if (input.content.length > 12000)
          throw new SessionControlError(
            "invalid_input",
            "SOUL.md must be 12000 characters or fewer",
          );
        if (assistant.kind === "companion" && (!name.trim() || name.length > 120))
          throw new SessionControlError("invalid_input", "Assistant name must be 1-120 characters");
        // 助理可能刚改过自己的 SOUL.md；修订号不一致时不覆盖，返回最新内容。
        if (current.revision !== input.revision) return { status: "conflict", soul: current };
        await deps.workspace.writeSoul(assistant.workspacePath, input.content);
        if (assistant.kind === "companion" && name !== current.name)
          store.setProfileName(input.assistantId, name, now());
        changed.fire();
        return { status: "saved", soul: await readSoul(store, input.assistantId) };
      };
      return input.assistantId === "core"
        ? save()
        : lockCompanion(dirname(deps.coreWorkspacePath), input.assistantId, save);
    },

    async getModelSettings(assistantId: string): Promise<ZbotModelSettings> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      if (assistantId === "core") await ensureCore(store);
      const assistant = store.getAssistant(assistantId);
      if (!assistant) throw new SessionControlError("invalid_input", "Assistant not found");
      return assistant.models;
    },

    async saveModelSettings(input: ZbotModelSettingsSaveInput): Promise<ZbotModelSettings> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const parsed = zbotModelSettingsSchema.safeParse(input.settings);
      if (
        !parsed.success ||
        (input.assistantId === "core" && parsed.data.chat.mode === "inherit-core")
      )
        throw new SessionControlError("invalid_input", "Model settings are invalid");
      const store = await deps.store();
      if (input.assistantId === "core") await ensureCore(store);
      if (!store.saveModelSettings(input.assistantId, parsed.data, now()))
        throw new SessionControlError("invalid_input", "Assistant not found");
      changed.fire();
      await syncChatModel(input.assistantId);
      if (input.assistantId === "core") {
        for (const assistant of store.listAssistants())
          if (assistant.kind === "companion" && assistant.models.chat.mode === "inherit-core")
            await syncChatModel(assistant.id);
      }
      return store.getAssistant(input.assistantId)!.models;
    },

    async runtimePreferences(target, global): Promise<ZbotRuntimePreferences> {
      try {
        return await resolveRuntimePreferences(target, global);
      } catch (error) {
        // 会话加载不能因 Zbot 失败而中断：读不到时按普通会话处理。
        deps.logger.warn(undefined, `zbot runtime preferences skipped (${(error as Error).name})`);
        return {};
      }
    },

    async requestRevision(input: ZbotRevisionInput): Promise<ZbotRevisionResult> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      const original = store.getDelegation(input.delegationId);
      if (!original) throw new SessionControlError("invalid_input", "Delegation not found");
      const { handle, context } = await client(true);
      const result = await handle.service.control.sendToSession(context, {
        session: toAppRef(original.target),
        prompt: input.text,
        requestId: input.requestId,
      });
      if (result.admission === "rejected")
        return { admission: "rejected", ...(result.reason ? { reason: result.reason } : {}) };
      const { id } = store.insertDelegation({
        assistantId: original.assistantId,
        target: toRef(result.operation.session, handle.sourceServerId),
        commandId: result.operation.commandId,
        kind: "send",
        title: titleOf(input.text),
        revisionOf: original.id,
        createdAt: now(),
      });
      changed.fire();
      tracker.ensure(true);
      return { admission: result.admission, delegationId: id };
    },

    async admitCommand(context: AppTrustedContext, target?: ZbotCommandTarget): Promise<void> {
      // 只有核心助理控制其他对话（spec「小 bot」）。小 bot 也是产品根会话，Host 会给它会话工具，
      // 所以在命令提交前按名册拒绝；停用后小 bot 会话按普通会话处理。
      if (context.caller === "client") return;
      if (!(await enabled())) return;
      const hostId = deps.appControl()?.sourceServerId;
      if (!hostId) return;
      const root = context.rootSession;
      const rootSource = root.sourceServerId ?? hostId;
      const ownSession =
        target?.sessionId === root.sessionId && (target.sourceServerId ?? hostId) === rootSource;
      if (ownSession) return;
      const assistant = (await deps.store()).findAssistantBySession(rootSource, root.sessionId);
      if (
        assistant?.kind === "companion" &&
        assistant.session &&
        resolveWorkspaceKey(assistant.session) === resolveWorkspaceKey(root)
      )
        throw new SessionControlError(
          "forbidden",
          "Zbot companions cannot create or control other sessions. Ask the user or the core Zbot assistant to handle this.",
        );
    },

    async recordCommand(event: ZbotCommandEvent): Promise<void> {
      const { context, result } = event;
      if (context.caller === "client") return;
      const root = context.rootSession;
      const operation = result.operation;
      if (!operation) return;
      const admission = "admission" in result ? result.admission : result.firstInput;
      if (admission === "rejected") return;
      // 等待开关或存储期间可能已停用并重开，旧回执不能写进新一轮跟进。
      const gen = generation;
      if (!(await enabled())) return;
      const hostId = deps.appControl()?.sourceServerId;
      if (!hostId) return;
      const store = await deps.store();
      if (gen !== generation) return;
      const assistant = store.findAssistantBySession(root.sourceServerId ?? hostId, root.sessionId);
      if (
        !assistant?.session ||
        resolveWorkspaceKey(assistant.session) !== resolveWorkspaceKey(root)
      )
        return;
      const { inserted } = store.insertDelegation({
        assistantId: assistant.id,
        target: toRef(operation.session, hostId),
        commandId: operation.commandId,
        kind: event.kind,
        title: titleOf(event.prompt),
        createdAt: now(),
      });
      if (!inserted) return;
      deps.logger.info(
        undefined,
        `zbot delegation recorded kind=${event.kind} session=${operation.sessionId}`,
      );
      changed.fire();
      tracker.ensure(true);
    },

    dispose() {
      generation++;
      lifetime.abort();
      clearOverviewProbes();
      reports.dispose();
      modelSubscription.dispose();
      scheduleChanges?.dispose();
      tracker.dispose();
      changed.dispose();
    },
  };
  return api;
}

export { ZBOT_OPEN_STATUSES };

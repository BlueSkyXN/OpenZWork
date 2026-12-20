import type { ModelSelectionView } from "@zcode/provider";
import { dirname } from "node:path";
import { lockAssistant } from "#src/zbot-openzwork/companion-workspace.js";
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
  type ZbotSessionRef,
  type ZbotDiscussionSource,
} from "#src/zbot-openzwork/contract.js";
import {
  auxiliaryOverride,
  effectiveChatModel,
  sameSelection,
  zbotModelSettingsSchema,
} from "#src/zbot-openzwork/models.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";
import {
  buildStoredOverview,
  createCausalPluginReader,
  createOverviewProbeQueue,
} from "#src/zbot-openzwork/overview-probe.js";
import { bindZbotReportSender, ZbotReportDelivery } from "#src/zbot-openzwork/report-delivery.js";
import { createZbotDelegationTracker } from "#src/zbot-openzwork/tracking.js";
import { createDiscussionPort } from "./discussion.js";
import { collectDeliveryFiles } from "./delivery-files.js";
import { startCoreTurn, type ZbotWorkspacePort, type ZbotProjectPort } from "./core-session.js";

export type { ZbotWorkspacePort, ZbotProjectPort } from "./core-session.js";

const OVERVIEW_WAIT_MS = 300;
const POLL_MS = 30_000;
const TITLE_LIMIT = 80;

export interface ZbotPluginState {
  enabled: boolean;
  /** 插件包目录，岗位模板从这里读取。 */
  rootPath?: string;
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
  const discussionChanged = new Emitter<ZbotDiscussionSource>();
  const scheduleChanges = deps.scheduleUsageChanged?.(() => changed.fire());
  const lifetime = new AbortController();
  let discussionLifetime = new AbortController();
  const assistantRoot = dirname(deps.coreWorkspacePath);
  let generation = 0;

  let knownEnabled: boolean | undefined;
  let pluginRead = 0;
  let appliedPluginRead = 0;
  let overviewStore: ZbotStore | undefined;
  let otherAttention: ZbotOverview["attention"] = [];

  // 总览允许跨代重读，写操作必须从入口携带原代次，不能在 await 之后重新取当前代次。
  const assertOpen = () => {
    if (lifetime.signal.aborted) throw new SessionControlError("cancelled", "Zbot service closed");
  };
  const assertCurrent = (gen: number) => {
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
    assertCurrent(gen);
    return { handle, context };
  }

  function applyEnabled(value: boolean, order: number): boolean {
    if (order < appliedPluginRead || lifetime.signal.aborted) return false;
    appliedPluginRead = order;
    const previous = knownEnabled;
    knownEnabled = value;
    if (previous && !value) {
      // 停用与重新开启之间的回执属于旧代际；先撤销它的查询、休眠和回流提交资格。
      generation++;
      prepared = undefined;
      discussionLifetime.abort();
      discussionLifetime = new AbortController();
      tracker.dispose();
      reports.dispose();
      reports = createReports();
      tracker = createTracker();
      otherAttention = [];
      overviewProbes.clear();
    }
    // 修复原因：其他窗口切换开关由当前 Host 任一读取首次观测到时，同步通知侧栏与设置页等所有订阅方重读。
    if (previous !== undefined && previous !== value) {
      changed.fire();
      return true;
    }
    return false;
  }

  async function enabled(
    fresh = false,
    onError: "skip" | "restrict" | "report" = "skip",
  ): Promise<boolean> {
    const order = ++pluginRead;
    try {
      const value = (await deps.plugin(fresh ? { fresh } : undefined)).enabled;
      applyEnabled(value, order);
    } catch (error) {
      // 查不到启用状态不能视作本人停用，更不能因此解除小 bot 的跨会话限制。
      deps.logger.warn(undefined, `zbot plugin state unavailable (${(error as Error).name})`);
      if (order >= appliedPluginRead) {
        if (onError === "report")
          throw new SessionControlError("unavailable", "Zbot plugin state unavailable");
        return onError === "restrict";
      }
    }
    // 迟到的错误也受读取顺序约束，调用方使用 Host 已采纳的开关状态。
    return !lifetime.signal.aborted && knownEnabled === true;
  }

  async function activeStore(gen: number, fresh = true): Promise<ZbotStore> {
    assertCurrent(gen);
    if (!(await enabled(fresh)))
      throw new SessionControlError("unavailable", "Zbot is not enabled");
    assertCurrent(gen);
    const store = await deps.store();
    assertCurrent(gen);
    return store;
  }

  const pluginReads = createCausalPluginReader(
    () => enabled(true, "report"),
    () => lifetime.signal.aborted,
  );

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
  async function verifyCore(store: ZbotStore, gen: number): Promise<void> {
    const core = store.getAssistant("core");
    if (!core?.session || !(await coreMissing(core.session))) return;
    assertCurrent(gen);
    store.releaseSession("core", core.session.sessionId, now());
    deps.logger.info(undefined, "zbot core session released: original session deleted");
  }

  // 配置只准备目录和资料，发出第一条消息或显式打开项目时才登记，避免设置产生空项目。
  let prepared: Promise<string> | undefined;
  async function prepareCore(store: ZbotStore, gen: number, refresh: boolean) {
    if (refresh || !prepared)
      prepared = (async () => {
        const plugin = await deps.plugin();
        assertCurrent(gen);
        const workspacePath = await deps.workspace.prepare(
          deps.coreWorkspacePath,
          plugin.rootPath,
          "core",
        );
        assertCurrent(gen);
        const core = store.saveCore({ workspacePath, now: now() });
        await deps.workspace.ensureSoul(workspacePath, CORE_SOUL, core.profile);
        return workspacePath;
      })();
    const current = prepared;
    try {
      return await current;
    } catch (error) {
      if (prepared === current) prepared = undefined;
      throw error;
    }
  }

  async function ensureCore(store: ZbotStore, gen: number, refresh = false): Promise<ZbotCore> {
    assertCurrent(gen);
    const workspacePath = await prepareCore(store, gen, refresh);
    assertCurrent(gen);
    const projectId = await deps.projects.ensure(workspacePath, "Zbot");
    assertCurrent(gen);
    store.saveCore({ workspacePath, projectId, now: now() });
    await verifyCore(store, gen).catch((error) =>
      deps.logger.warn(undefined, `zbot core verification skipped (${(error as Error).name})`),
    );
    assertCurrent(gen);
    const core = store.getAssistant("core")!;
    return { workspacePath, projectId, ...(core.session ? { session: core.session } : {}) };
  }

  async function readSoul(store: ZbotStore, assistantId: string): Promise<ZbotSoul> {
    const assistant = store.getAssistant(assistantId);
    if (!assistant) throw new SessionControlError("invalid_input", "Assistant not found");
    const name = assistant.kind === "companion" ? assistant.profile.name : "";
    if (assistant.kind === "companion")
      await deps.workspace.ensureSoul(assistant.workspacePath, "", assistant.profile);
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

  const storedOverview = () =>
    buildStoredOverview(
      knownEnabled,
      overviewStore,
      otherAttention,
      deps.appControl()?.sourceServerId,
    );

  async function refreshLiveOverview(store: ZbotStore, gen: number) {
    assertCurrent(gen);
    // 总览只核对会话，目录准备由显式打开和写操作负责，避免后台探测在停用后继续写文件。
    await verifyCore(store, gen);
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

  const overviewProbes = createOverviewProbeQueue({
    run: refreshLiveOverview,
    isCurrent: (gen) => !lifetime.signal.aborted && gen === generation,
    snapshot: () => JSON.stringify(storedOverview()),
    onOutdated: () => changed.fire(),
  });

  /**
   * 把对话模型的当前生效值交给助理会话。已交出同一值时不动；会话未加载时 Host 无法切换，
   * 保持待交出，下次加载由运行时偏好带给 CLI。串行执行，避免保存与默认模型变化同时下发。
   */
  let modelSync: Promise<void> = Promise.resolve();
  function syncChatModel(assistantId: string, gen: number): Promise<void> {
    const run = modelSync.then(async () => {
      if (lifetime.signal.aborted || gen !== generation) return;
      const store = await activeStore(gen);
      const assistant = store.getAssistant(assistantId);
      if (!assistant?.session) return;
      const effective = effectiveChatModel(
        assistant.models,
        await deps.models.getView(),
        store.getAssistant("core")?.models,
      );
      if (gen !== generation || !effective || sameSelection(effective, assistant.chatApplied))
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
      if (gen !== generation) return;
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
    const gen = generation;
    if (lifetime.signal.aborted || !(await enabled())) return {};
    const store = await deps.store();
    assertCurrent(gen);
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
    assertCurrent(gen);
    if (!assigned || sameSelection(assigned, assistant.chatApplied)) return { auxiliaryModels };
    // 交出即记为已交出：CLI 恢复后切换，失败时保留原模型并记录，不再反复下发同一值。
    store.setChatApplied(assistant.id, target.sessionId, assigned);
    return { auxiliaryModels, assignedModel: assigned };
  }

  const modelSubscription = deps.models.onDidChange(() => {
    if (lifetime.signal.aborted) return;
    const gen = generation;
    void (async () => {
      const store = await deps.store();
      if (lifetime.signal.aborted) return;
      for (const assistant of store.listAssistants())
        if (assistant.session) await syncChatModel(assistant.id, gen);
    })().catch((error) =>
      deps.logger.warn(undefined, `zbot chat model sync skipped (${(error as Error).name})`),
    );
  });

  async function startCore(input: ZbotStartInput, textOnly = false) {
    const gen = generation;
    const store = await activeStore(gen);
    // 名册的条件更新只能拦住第二次绑定，拦不住另一窗口先建出孤立会话。
    // 存储初始化可能迁移工作区，先等它完成，再在跨 Host 锁内重新核对开关和绑定。
    return lockAssistant(assistantRoot, "core", async () => {
      assertCurrent(gen);
      if (!(await enabled(true)))
        throw new SessionControlError("unavailable", "Zbot is not enabled");
      return startCoreTurn(input, textOnly, {
        store,
        deps,
        client,
        now,
        ensure: () => ensureCore(store, gen, true),
        current: () => assertCurrent(gen),
        changed: () => changed.fire(),
      });
    });
  }

  async function discussionPorts(fresh: boolean) {
    const gen = generation;
    const store = await activeStore(gen, fresh);
    const host = deps.appControl()?.sourceServerId;
    if (!host) throw new Error("zbot.discuss.unavailable");
    // 停用中止当前代的等待，重开后新的请求使用独立信号。
    const signal = discussionLifetime.signal;
    return {
      host,
      generation: gen,
      store,
      client: (write: boolean) => client(write, signal),
      verifyCore: () => verifyCore(store, gen),
      now,
      enabled: () => enabled(true),
      startCore: (input: ZbotStartInput) => startCore(input, true),
      signal,
      current: () => assertCurrent(gen),
      readCommandReply: deps.readCommandReply,
      changed: (source: ZbotDiscussionSource) => discussionChanged.fire(source),
    };
  }
  const api: ZbotServiceInstance = {
    onDidChange: changed.event,
    ...createDiscussionPort(discussionPorts, discussionChanged.event),

    async resume() {
      if (lifetime.signal.aborted) return;
      const store = await deps.store();
      if (lifetime.signal.aborted) return;
      if (store.openDelegations().length) tracker.ensure();
      if (store.automatic.nextDue() !== undefined) reports.wake();
    },

    async listDeliveryFiles() {
      const gen = generation;
      const store = await activeStore(gen);
      const host = deps.appControl()?.sourceServerId;
      if (!host) throw new SessionControlError("unavailable", "Session control is unavailable");
      const files = await collectDeliveryFiles(store, assistantRoot, host, lifetime.signal);
      assertCurrent(gen);
      return files;
    },

    async getAutomaticUsage() {
      return (await activeStore(generation)).automatic.usage(now());
    },

    async updateAutomaticSettings(input) {
      const gen = generation;
      const store = await activeStore(gen);
      assertCurrent(gen);
      const usage = store.automatic.configure(input, now());
      reports.wake();
      changed.fire();
      return usage;
    },

    async setEnabled(value: boolean): Promise<ZbotOverview> {
      await deps.setPluginEnabled(value);
      assertOpen();
      const order = ++pluginRead;
      pluginReads.invalidate();
      const notified = applyEnabled(value, order);
      if (!notified) changed.fire();
      return api.getOverview();
    },

    async getOverview(): Promise<ZbotOverview> {
      const disabledOverview = (): ZbotOverview => ({
        enabled: false,
        core: null,
        delegations: [],
        attention: [],
      });
      assertOpen();
      // 关闭 Host 时连仍在等待 CLI 或打开 SQLite 的调用也应立即退出。
      const closed = Promise.withResolvers<never>();
      const onAbort = () =>
        closed.reject(new SessionControlError("cancelled", "Zbot service closed"));
      lifetime.signal.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        for (;;) {
          await Promise.race([pluginReads.next(), closed.promise]);
          assertOpen();
          // 修复原因：在读取开关、打开存储或跨会话实时探测任一阶段确认已关闭（且 Host 未销毁）时都返回空态，
          // 停用后又重开则切入新代际重新读取，避免设置页收到 cancelled 并把开关置为不可用。
          if (!knownEnabled) return disabledOverview();
          const gen = generation;
          const store = await Promise.race([deps.store(), closed.promise]);
          assertOpen();
          if (!knownEnabled) return disabledOverview();
          if (gen !== generation) continue;
          overviewStore = store;
          const read = overviewProbes.enqueue(store, gen);
          const finished = await Promise.race([
            read.done.then(
              () => true,
              (error) => {
                if (!lifetime.signal.aborted && gen !== generation) return true;
                throw error;
              },
            ),
            closed.promise,
            new Promise<false>((resolve) => {
              timer = setTimeout(() => resolve(false), OVERVIEW_WAIT_MS);
            }),
          ]);
          clearTimeout(timer);
          timer = undefined;
          assertOpen();
          if (!knownEnabled) return disabledOverview();
          if (gen !== generation) continue;
          const result = storedOverview();
          if (!finished) read.shown.add(JSON.stringify(result));
          return result;
        }
      } finally {
        clearTimeout(timer);
        lifetime.signal.removeEventListener("abort", onAbort);
      }
    },

    async openCore(): Promise<ZbotCore> {
      const gen = generation;
      const store = await activeStore(gen);
      return ensureCore(store, gen, true);
    },

    startCore: (input) => startCore(input),

    async getSoul(assistantId: string): Promise<ZbotSoul> {
      const gen = generation;
      const store = await activeStore(gen);
      assertCurrent(gen);
      if (assistantId === "core") await prepareCore(store, gen, false);
      return readSoul(store, assistantId);
    },

    async saveSoul(input: ZbotSoulSaveInput): Promise<ZbotSoulSaveResult> {
      const gen = generation;
      const store = await activeStore(gen);
      assertCurrent(gen);
      if (input.assistantId === "core") await prepareCore(store, gen, false);
      const save = async (): Promise<ZbotSoulSaveResult> => {
        assertCurrent(gen);
        const current = await readSoul(store, input.assistantId);
        assertCurrent(gen);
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
        assertCurrent(gen);
        if (assistant.kind === "companion" && name !== current.name)
          store.setProfileName(input.assistantId, name, now());
        changed.fire();
        return { status: "saved", soul: await readSoul(store, input.assistantId) };
      };
      // 修订检查与替换在同一个跨窗口锁中执行，核心和小 bot 共用这条写路径。
      return lockAssistant(assistantRoot, input.assistantId, save);
    },

    async getModelSettings(assistantId: string): Promise<ZbotModelSettings> {
      const gen = generation;
      const store = await activeStore(gen);
      assertCurrent(gen);
      if (assistantId === "core") await prepareCore(store, gen, false);
      const assistant = store.getAssistant(assistantId);
      if (!assistant) throw new SessionControlError("invalid_input", "Assistant not found");
      return assistant.models;
    },

    async saveModelSettings(input: ZbotModelSettingsSaveInput): Promise<ZbotModelSettings> {
      const gen = generation;
      const parsed = zbotModelSettingsSchema.safeParse(input.settings);
      if (
        !parsed.success ||
        (input.assistantId === "core" && parsed.data.chat.mode === "inherit-core")
      )
        throw new SessionControlError("invalid_input", "Model settings are invalid");
      const store = await activeStore(gen);
      assertCurrent(gen);
      if (input.assistantId === "core") await prepareCore(store, gen, false);
      assertCurrent(gen);
      if (!store.saveModelSettings(input.assistantId, parsed.data, now()))
        throw new SessionControlError("invalid_input", "Assistant not found");
      changed.fire();
      await syncChatModel(input.assistantId, gen);
      assertCurrent(gen);
      if (input.assistantId === "core") {
        for (const assistant of store.listAssistants())
          if (assistant.kind === "companion" && assistant.models.chat.mode === "inherit-core")
            await syncChatModel(assistant.id, gen);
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
      const gen = generation;
      const store = await activeStore(gen);
      assertCurrent(gen);
      const original = store.getDelegation(input.delegationId);
      if (!original) throw new SessionControlError("invalid_input", "Delegation not found");
      const { handle, context } = await client(true);
      assertCurrent(gen);
      const result = await handle.service.control.sendToSession(context, {
        session: toAppRef(original.target),
        prompt: input.text,
        requestId: input.requestId,
      });
      assertCurrent(gen);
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
      assertOpen();
      const hostId = deps.appControl()?.sourceServerId;
      if (!hostId) return;
      const root = context.rootSession;
      const rootSource = root.sourceServerId ?? hostId;
      const ownSession =
        target?.sessionId === root.sessionId && (target.sourceServerId ?? hostId) === rootSource;
      if (ownSession) return;
      const store = await deps.store();
      if (!store.companions.ownsSession(rootSource, root)) return;
      if (await enabled(true, "restrict"))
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
      const hostId = deps.appControl()?.sourceServerId;
      if (!hostId) return;
      const store = await deps.store();
      if (gen !== generation) return;
      const assistant = store.findAssistantBySession(root.sourceServerId ?? hostId, root.sessionId);
      // ZB-28：允许助理操作本会话，但不要把自己的输入登记为跨会话委托。
      if (
        operation.session.sessionId === root.sessionId &&
        (operation.session.sourceServerId ?? hostId) === (root.sourceServerId ?? hostId)
      )
        return;
      if (
        !assistant?.session ||
        resolveWorkspaceKey(assistant.session) !== resolveWorkspaceKey(root)
      )
        return;
      if (!(await enabled(true)) || gen !== generation) return;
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
      discussionLifetime.abort();
      pluginReads.clear(false);
      overviewProbes.clear();
      reports.dispose();
      modelSubscription.dispose();
      scheduleChanges?.dispose();
      tracker.dispose();
      discussionChanged.dispose();
      changed.dispose();
    },
  };
  return api;
}

export { ZBOT_OPEN_STATUSES };

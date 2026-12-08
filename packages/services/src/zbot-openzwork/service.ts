import type { ModelSelectionView } from "@zcode/provider";
import { dirname } from "node:path";
import { lockCompanion } from "#src/zbot-openzwork/companion-workspace.js";
import { delegationStatusOf, toAppRef, toRef } from "#src/zbot-openzwork/session-refs.js";
import { CORE_SOUL, soulRevision } from "#src/zbot-openzwork/soul.js";
import { Emitter, type Event } from "@zcode/rpc";
import { resolveWorkspaceKey, type ModelSelection } from "@zcode/shared";
import {
  SessionControlError,
  type AppSessionRef,
  type AppTrustedContext,
  type CreateSessionResult,
  type OperationSnapshot,
  type SendToSessionResult,
} from "@zcode/session-control/contracts";
import type { AppControlServiceHandle } from "#src/app-control/contract.js";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import {
  ZBOT_OPEN_STATUSES,
  ZBOT_PLUGIN_ID,
  type IZbotService,
  type ZbotAttentionItem,
  type ZbotCore,
  type ZbotDelegation,
  type ZbotDelegationStatus,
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

/** 面板一次展示的已结束委托条数；存储另有上限。 */
const OVERVIEW_SETTLED = 50;
const POLL_MS = 30_000;
/** 每次读总览最多核对的运行中会话数。 */
const ATTENTION_PROBE_LIMIT = 20;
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
  /** 读取会话最新一条助理答复的文字；读不到时返回 undefined。 */
  readLatestReply: (target: ZbotSessionRef) => Promise<string | undefined>;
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

const SETTLED: readonly ZbotDelegationStatus[] = ["completed", "failed", "interrupted"];

export function createZbotService(deps: ZbotServiceDeps): ZbotServiceInstance {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? POLL_MS;
  const changed = new Emitter<void>();
  const scheduleChanges = deps.scheduleUsageChanged?.(() => changed.fire());
  let disposed = false;
  let generation = 0;
  let pump: Promise<void> | undefined;
  let pumpController: AbortController | undefined;

  const assertCurrent = (gen: number) => () => {
    if (disposed || gen !== generation)
      throw new SessionControlError("cancelled", "Zbot service generation changed");
  };

  async function client(write: boolean, signal: AbortSignal = new AbortController().signal) {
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
      assertCurrent: assertCurrent(gen),
    });
    return { handle, context };
  }

  async function enabled(fresh = false): Promise<boolean> {
    try {
      return (await deps.plugin(fresh ? { fresh } : undefined)).enabled;
    } catch (error) {
      deps.logger.warn(undefined, `zbot plugin state unavailable (${(error as Error).name})`);
      return false;
    }
  }

  const reports = new ZbotReportDelivery({
    store: deps.store,
    enabled: () => enabled(true),
    now,
    changed: () => changed.fire(),
    warn: (error) => deps.logger.warn(undefined, `zbot report deferred (${(error as Error).name})`),
    sender: async (signal) => {
      const { handle, context } = await client(true, signal);
      return bindZbotReportSender(handle, context);
    },
  });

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
    await verifyCore(store).catch((error) =>
      deps.logger.warn(undefined, `zbot core verification skipped (${(error as Error).name})`),
    );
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

  async function settle(
    store: ZbotStore,
    delegation: ZbotDelegation,
    status: ZbotDelegationStatus,
  ) {
    let preview: string | undefined;
    if (status === "completed") {
      preview = await deps.readLatestReply(delegation.target).catch(() => undefined);
    }
    store.updateDelegation(
      delegation.id,
      {
        status,
        attention: null,
        settledAt: now(),
        ...(preview ? { preview } : {}),
      },
      now(),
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
          now(),
        );
        dirty = true;
      }
    }
    if (dirty) reports.wake();
    return dirty;
  }

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      });
    });

  /**
   * 跟进未结束的委托。每轮先取一次即时快照；随后只等待不在待处理状态的命令，
   * 避免待处理命令让 any 模式的等待立即返回而空转。
   */
  async function track(signal: AbortSignal): Promise<void> {
    const store = await deps.store();
    const stopped = () => signal.aborted || disposed;
    while (!stopped()) {
      if (!(await enabled()) || stopped()) return;
      const open = store.openDelegations();
      if (!open.length) return;
      const batch = open.slice(0, 100);
      const operations = (items: readonly ZbotDelegation[]) =>
        items.map((entry) => ({ session: toAppRef(entry.target), commandId: entry.commandId }));
      try {
        const { handle, context } = await client(false, signal);
        const snapshot = await handle.service.control.waitSessions(context, {
          operations: operations(batch),
          mode: "any",
          timeoutMs: 0,
        });
        if (stopped()) return;
        if (await apply(store, batch, snapshot.operations)) changed.fire();
        if (stopped()) return;
        const waiting = store
          .openDelegations()
          .slice(0, 100)
          .filter((entry) => entry.status !== "needs_attention");
        if (waiting.length) {
          const result = await handle.service.control.waitSessions(context, {
            operations: operations(waiting),
            mode: "any",
            timeoutMs: pollMs,
          });
          if (stopped()) return;
          if (await apply(store, waiting, result.operations)) changed.fire();
        } else {
          await sleep(pollMs, signal);
        }
      } catch (error) {
        if (stopped()) return;
        deps.logger.warn(undefined, `zbot tracking paused (${(error as Error).name})`);
        await sleep(pollMs, signal);
      }
      if (stopped()) return;
      store.pruneSettled();
    }
  }

  function ensureTracking(): void {
    if (pump || disposed) return;
    pumpController = new AbortController();
    pump = track(pumpController.signal).finally(() => {
      pump = undefined;
      pumpController = undefined;
    });
  }

  /** 需要本人处理的事项：委托目标，以及本机 Host 上其他等你处理的会话（含助理自己的会话）。 */
  async function attentionItems(open: readonly ZbotDelegation[]): Promise<ZbotAttentionItem[]> {
    const items: ZbotAttentionItem[] = open
      .filter((entry) => entry.status === "needs_attention")
      .map((entry) => ({
        session: entry.target,
        title: entry.title,
        delegationId: entry.id,
        ...(entry.attention ? { attention: entry.attention } : {}),
      }));
    try {
      const { handle, context } = await client(false);
      const page = await handle.service.control.listSessions(context, {
        archived: "exclude",
        limit: 200,
      });
      // 修复原因：列表的状态只来自项目树（运行中、空闲、未知），等审批的会话也只是「运行中」，
      // 所以这里原来一项都列不出来。运行中的本机会话再读一次实时摘要，确认在等你才列入。
      const candidates = page.sessions.filter(
        (entry) =>
          (entry.status === "running" || entry.status === "needs_attention") &&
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
          items.push({ session: toRef(entry.session, handle.sourceServerId), title: entry.title });
      });
    } catch (error) {
      deps.logger.debug(undefined, `zbot attention listing skipped (${(error as Error).name})`);
    }
    return items;
  }

  /**
   * 把对话模型的当前生效值交给助理会话。已交出同一值时不动；会话未加载时 Host 无法切换，
   * 保持待交出，下次加载由运行时偏好带给 CLI。串行执行，避免保存与默认模型变化同时下发。
   */
  let modelSync: Promise<void> = Promise.resolve();
  function syncChatModel(assistantId: string): Promise<void> {
    const run = modelSync.then(async () => {
      if (disposed || !(await enabled())) return;
      const store = await deps.store();
      const assistant = store.getAssistant(assistantId);
      if (!assistant?.session) return;
      const effective = effectiveChatModel(
        assistant.models,
        await deps.models.getView(),
        store.getAssistant("core")?.models,
      );
      if (disposed || !effective || sameSelection(effective, assistant.chatApplied)) return;
      try {
        await deps.applySessionModel(assistant.session, effective);
      } catch (error) {
        deps.logger.info(
          undefined,
          `zbot chat model waits for the next session load (${(error as Error).name})`,
        );
        return;
      }
      if (disposed) return;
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
    if (disposed || !(await enabled())) return {};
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
    if (disposed) return;
    void (async () => {
      const store = await deps.store();
      if (disposed) return;
      for (const assistant of store.listAssistants())
        if (assistant.session) await syncChatModel(assistant.id);
    })().catch((error) =>
      deps.logger.warn(undefined, `zbot chat model sync skipped (${(error as Error).name})`),
    );
  });

  const api: ZbotServiceInstance = {
    onDidChange: changed.event,

    async resume() {
      if (disposed) return;
      const store = await deps.store();
      if (disposed) return;
      if (store.openDelegations().length) ensureTracking();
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
      changed.fire();
      return api.getOverview();
    },

    async getOverview(): Promise<ZbotOverview> {
      // 刚在设置里开启时，短期缓存仍是旧状态；总览按当前状态读取。
      if (!(await enabled(true)))
        return { enabled: false, core: null, delegations: [], attention: [] };
      const store = await deps.store();
      // Zbot 默认开启后，侧栏入口一加载就会读总览。这里只读已有的核心：专属目录和「Zbot」项目
      // 在发第一条消息或打开资料、模型时才建立，没用过 Zbot 的桌面不会凭空多出一个项目
      // （按项目列出的页面如工作流总览也因此多出一组，桌面 E2E 暴露了这一点）。
      const core = store.getAssistant("core") ? await ensureCore(store) : null;
      const open = store.openDelegations();
      if (open.length) ensureTracking();
      if (store.automatic.nextDue() !== undefined) reports.wake();
      return {
        enabled: true,
        core,
        delegations: [...open.reverse(), ...store.recentSettled(OVERVIEW_SETTLED)],
        attention: await attentionItems(open),
      };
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
      ensureTracking();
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
      if (!(await enabled())) return;
      const hostId = deps.appControl()?.sourceServerId;
      if (!hostId) return;
      const store = await deps.store();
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
      ensureTracking();
    },

    dispose() {
      disposed = true;
      generation++;
      reports.dispose();
      modelSubscription.dispose();
      scheduleChanges?.dispose();
      pumpController?.abort();
      changed.dispose();
    },
  };
  return api;
}

export { ZBOT_OPEN_STATUSES };

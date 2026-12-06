import { Emitter } from "@zcode/rpc";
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
  type ZbotOverview,
  type ZbotProfile,
  type ZbotProfileSaveInput,
  type ZbotProfileSaveResult,
  type ZbotRevisionInput,
  type ZbotRevisionResult,
  type ZbotStartInput,
  type ZbotStartResult,
  type ZbotSessionRef,
} from "#src/zbot-openzwork/contract.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";

/** 面板一次展示的已结束委托条数；存储另有上限。 */
const OVERVIEW_SETTLED = 50;
const POLL_MS = 30_000;
const TITLE_LIMIT = 80;

export interface ZbotPluginState {
  enabled: boolean;
  /** 插件包目录，岗位模板从这里读取。 */
  rootPath?: string;
}

export interface ZbotWorkspacePort {
  /** 建立专属工作区与助理标记，并在缺少时写入岗位模板；返回规范化后的目录。 */
  prepare(path: string, templateRoot: string | undefined, assistantId: string): Promise<string>;
  /** 写出插件 Hook 读取的资料文件。 */
  writeProfile(
    workspacePath: string,
    profile: { name: string; role: string; memory: string },
  ): Promise<void>;
}

export interface ZbotProjectPort {
  /** 按目录查找或新建项目，返回项目 ID。项目库是唯一事实源。 */
  ensure(workspacePath: string, name: string): Promise<string>;
}

export interface ZbotServiceDeps {
  store: () => Promise<ZbotStore>;
  plugin: () => Promise<ZbotPluginState>;
  appControl: () => AppControlServiceHandle | undefined;
  workspace: ZbotWorkspacePort;
  projects: ZbotProjectPort;
  /** 读取会话最新一条助理答复的文字；读不到时返回 undefined。 */
  readLatestReply: (target: ZbotSessionRef) => Promise<string | undefined>;
  coreWorkspacePath: string;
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

export interface ZbotServiceInstance extends IZbotService {
  /** AppControl 接纳会话写命令后调用；只记录名册中会话发出的、已接纳或接纳未知的命令。 */
  recordCommand(event: ZbotCommandEvent): Promise<void>;
  dispose(): void;
}

/** 引用缺来源时属于当前 Host（session-control 的引用里来源可省略）。 */
const toRef = (session: AppSessionRef, hostId: string): ZbotSessionRef => ({
  sourceServerId: session.sourceServerId ?? hostId,
  workspacePath: session.workspacePath,
  ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
  sessionId: session.sessionId,
});

const toAppRef = (session: ZbotSessionRef): AppSessionRef => ({
  kind: "app",
  sourceServerId: session.sourceServerId,
  workspacePath: session.workspacePath,
  ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
  sessionId: session.sessionId,
});

function titleOf(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
}

/** 操作快照映射为委托状态；unknown 与 idle 不改变已有状态（不能单独结案）。 */
export function delegationStatusOf(
  snapshot: OperationSnapshot<AppSessionRef>,
): ZbotDelegationStatus | undefined {
  switch (snapshot.status) {
    case "accepted":
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "needs_attention":
      return "needs_attention";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      return undefined;
  }
}

const SETTLED: readonly ZbotDelegationStatus[] = ["completed", "failed", "interrupted"];

export function createZbotService(deps: ZbotServiceDeps): ZbotServiceInstance {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? POLL_MS;
  const changed = new Emitter<void>();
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

  async function enabled(): Promise<boolean> {
    try {
      return (await deps.plugin()).enabled;
    } catch (error) {
      deps.logger.warn(undefined, `zbot plugin state unavailable (${(error as Error).name})`);
      return false;
    }
  }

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
        const core = store.saveCore({ workspacePath, projectId, now: now() });
        if (core.profile.revision > 0)
          await deps.workspace.writeProfile(workspacePath, core.profile);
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

  async function settle(
    store: ZbotStore,
    delegation: ZbotDelegation,
    status: ZbotDelegationStatus,
  ) {
    let preview: string | undefined;
    if (status === "completed") {
      preview = await deps.readLatestReply(delegation.target).catch(() => undefined);
    }
    store.updateDelegation(delegation.id, {
      status,
      attention: null,
      settledAt: now(),
      ...(preview ? { preview } : {}),
    });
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
        store.updateDelegation(delegation.id, {
          status,
          attention: attention
            ? { kind: attention.kind, ...(attention.message ? { message: attention.message } : {}) }
            : null,
        });
        dirty = true;
      }
    }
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

  async function attentionItems(
    open: readonly ZbotDelegation[],
    core: ZbotCore,
  ): Promise<ZbotAttentionItem[]> {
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
      for (const entry of page.sessions) {
        if (entry.status !== "needs_attention") continue;
        if ((entry.session.sourceServerId ?? handle.sourceServerId) !== handle.sourceServerId)
          continue;
        if (core.session && entry.session.sessionId === core.session.sessionId) continue;
        if (items.some((item) => item.session.sessionId === entry.session.sessionId)) continue;
        items.push({ session: toRef(entry.session, handle.sourceServerId), title: entry.title });
      }
    } catch (error) {
      deps.logger.debug(undefined, `zbot attention listing skipped (${(error as Error).name})`);
    }
    return items;
  }

  return {
    onDidChange: changed.event,

    async getOverview(): Promise<ZbotOverview> {
      if (!(await enabled())) return { enabled: false, core: null, delegations: [], attention: [] };
      const store = await deps.store();
      const core = await ensureCore(store);
      const open = store.openDelegations();
      if (open.length) ensureTracking();
      return {
        enabled: true,
        core,
        delegations: [...open.reverse(), ...store.recentSettled(OVERVIEW_SETTLED)],
        attention: await attentionItems(open, core),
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
      const result = await handle.service.control.createSession(context, {
        project: { kind: "app", projectId: core.projectId, sourceServerId: handle.sourceServerId },
        prompt: input.prompt,
        requestId: input.requestId,
        mode: "build",
      });
      if (result.creation !== "created" || !result.session)
        return {
          creation: result.creation === "rejected" ? "rejected" : "unknown",
          ...(result.reason ? { reason: result.reason } : {}),
        };
      const session = toRef(result.session, handle.sourceServerId);
      const adopted = store.adoptSession("core", session, now());
      deps.logger.info(undefined, `zbot core session created session=${session.sessionId}`);
      changed.fire();
      return { creation: "created", session: adopted.session ?? session };
    },

    async getProfile(assistantId: string): Promise<ZbotProfile> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      if (assistantId === "core") await ensureCore(store);
      const assistant = store.getAssistant(assistantId);
      if (!assistant) throw new SessionControlError("invalid_input", "Assistant not found");
      return assistant.profile;
    },

    async saveProfile(input: ZbotProfileSaveInput): Promise<ZbotProfileSaveResult> {
      if (!(await enabled())) throw new SessionControlError("unavailable", "Zbot is not enabled");
      const store = await deps.store();
      const assistant = store.getAssistant(input.assistantId);
      if (!assistant) throw new SessionControlError("invalid_input", "Assistant not found");
      const fields = { name: input.name, role: input.role, memory: input.memory };
      const result = store.saveProfile(
        input.assistantId,
        { ...fields, revision: input.revision },
        now(),
      );
      if (!result?.saved)
        return { status: "conflict", profile: result?.profile ?? assistant.profile };
      await deps.workspace.writeProfile(assistant.workspacePath, fields);
      changed.fire();
      return { status: "saved", profile: result.profile };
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
      if (!assistant) return;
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
      pumpController?.abort();
      changed.dispose();
    },
  };
}

export { ZBOT_OPEN_STATUSES };

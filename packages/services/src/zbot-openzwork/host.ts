import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkspaceKey } from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import type { AppControlService, AppControlServiceHandle } from "#src/app-control/contract.js";
import type { LocalCredentialService } from "#src/credential/credentialService.js";
import { createZbotDispatch } from "#src/zbot-openzwork/dispatch.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getAppConfigDir, getZCodeDataRootDir } from "#src/paths.js";
import type { IProjectService } from "#src/project/contract.js";
import type { IModelSelectionService } from "#src/model-provider/providerFacadeServices.js";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import {
  assertV4CommandAckOk,
  createHostCommandEnvelope,
  sendHostCasCommandV4,
} from "#src/zcode-agent/zcodeV4HostCommand.js";
import { createZbotCompanions } from "#src/zbot-openzwork/companions.js";
import { ZBOT_PLUGIN_ID, type ZbotSessionRef } from "#src/zbot-openzwork/contract.js";
import { observeZbotCommands } from "#src/zbot-openzwork/observer.js";
import {
  createZbotService,
  type ZbotPluginState,
  type ZbotServiceInstance,
} from "#src/zbot-openzwork/service.js";
import { ZbotStore } from "#src/zbot-openzwork/store.js";
import { createZbotSchedulePort, type ZbotSchedulePort } from "#src/zbot-openzwork/schedules.js";
import { clearCompanionWorkspace } from "#src/zbot-openzwork/companion-workspace.js";
import { createZbotProjects, createZbotWorkspace } from "#src/zbot-openzwork/workspace.js";

const PLUGIN_STATE_TTL_MS = 2_000;

export interface HostZbotDeps {
  agent: Pick<
    IZCodeAgentService,
    | "listPlugins"
    | "setPluginEnabled"
    | "readSessionMessages"
    | "sendConversationCommandV4"
    | "listAutomations"
    | "setAutomationEnabled"
  >;
  projects: Pick<IProjectService, "readProjects" | "saveProject" | "readTree">;
  credentials: Pick<LocalCredentialService, "loadMany" | "saveIfAbsent" | "updateMany">;
  models: Pick<IModelSelectionService, "getView" | "onDidChange">;
}

export interface HostZbot {
  service: ZbotServiceInstance;
  schedules: ZbotSchedulePort;
  dispatch: ReturnType<typeof createZbotDispatch>;
  companions: ReturnType<typeof createZbotCompanions>;
  /** 包装 AppControl，使会话写命令的回执交给 Zbot 服务。 */
  observe(service: AppControlService): AppControlService;
  /** AppControl 建好后交给 Zbot 服务（与扩展网关拿到的是同一个）。 */
  attach(handle: AppControlServiceHandle): void;
  dispose(): void;
}

/** 桌面本机 Host 的 Zbot 装配：数据在 ~/.openzwork/v2/zbot.sqlite 与 ~/.openzwork/zbot/。 */
export function createHostZbot(deps: HostZbotDeps): HostZbot {
  const logger = createServiceLogger("zbot");
  const dataRoot = join(getZCodeDataRootDir(), "zbot");
  let handle: AppControlServiceHandle | undefined;
  let store: Promise<ZbotStore> | undefined;
  const scheduleChanges = new Emitter<void>();
  const dbPath = join(getAppConfigDir(), "zbot.sqlite");
  const openStore = () => (store ??= ZbotStore.open(dbPath, join(getZCodeDataRootDir(), "backup")));
  let cached: { at: number; value: Promise<ZbotPluginState> } | undefined;

  const readPlugin = async (): Promise<ZbotPluginState> => {
    await mkdir(dataRoot, { recursive: true });
    const result = await deps.agent.listPlugins({ workspacePath: dataRoot, configScope: "user" });
    const plugin = result.plugins.find((entry) => entry.id === ZBOT_PLUGIN_ID);
    // 与扩展宿主相同的口径：只认用户级启用，插件包缺失视为未启用。
    const enabled = Boolean(
      plugin?.enabled && plugin.enabledSource !== "workspace" && plugin.packageStatus !== "missing",
    );
    return { enabled, ...(plugin?.rootPath ? { rootPath: plugin.rootPath } : {}) };
  };

  const readLatestReply = async (target: ZbotSessionRef) => {
    const messages = await deps.agent.readSessionMessages({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      sessionId: target.sessionId,
      direction: "backward",
      limit: 20,
    });
    for (const message of messages) {
      if (message.info.role !== "assistant") continue;
      const text = message.parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim();
      if (text) return text;
    }
    return undefined;
  };

  const workspace = createZbotWorkspace();
  const projects = createZbotProjects(deps.projects);
  const assistantRoot = join(dataRoot, "assistants");
  const service = createZbotService({
    store: openStore,
    scheduleUsageChanged: scheduleChanges.event,
    plugin: (options) => {
      const at = Date.now();
      if (options?.fresh || !cached || at - cached.at > PLUGIN_STATE_TTL_MS)
        cached = { at, value: readPlugin() };
      return cached.value;
    },
    // 设置 → Zbot 的开关只改用户级启用状态；写完清掉缓存，下一次读取拿到新状态。
    setPluginEnabled: async (enabled) => {
      await mkdir(dataRoot, { recursive: true });
      await deps.agent.setPluginEnabled({
        workspacePath: dataRoot,
        pluginId: ZBOT_PLUGIN_ID,
        enabled,
        scope: "user",
      });
      cached = undefined;
    },
    appControl: () => handle,
    workspace,
    projects,
    readLatestReply,
    coreWorkspacePath: join(dataRoot, "assistants", "core"),
    models: deps.models,
    // 与桌面工具条同一条 V4 命令：模型与档位一次切换，并在会话里留下模型变化标记。
    applySessionModel: async (session, selection) => {
      await sendHostCasCommandV4({
        send: (envelope) =>
          deps.agent.sendConversationCommandV4({
            workspacePath: session.workspacePath,
            ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
            envelope,
          }),
        type: "switchModelConfig",
        payload: {
          provider: selection.providerId,
          model: selection.modelId,
          thought: selection.options?.reasoningLevel ?? "",
        },
        sessionId: session.sessionId,
        contextMessage: `zbot session=${session.sessionId}`,
      });
    },
    logger,
  });

  const control = {
    storeIfPresent: async () => {
      if (!store) {
        try {
          await access(dbPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      }
      return openStore();
    },
    source: () => handle?.sourceServerId,
    enabled: async () => (await readPlugin()).enabled,
    changed: () => scheduleChanges.fire(),
    now: Date.now,
  };
  return {
    service,
    companions: createZbotCompanions({
      root: assistantRoot,
      store: openStore,
      plugin: readPlugin,
      host: control.source,
      workspace,
      projects,
      models: () => deps.models.getView(),
      changed: control.changed,
      clearWorkspace: async (root, id, remove) =>
        clearCompanionWorkspace(root, id, remove, (await readPlugin()).rootPath),
      directories: async () => {
        const local = await deps.projects.readProjects({ hostId: control.source() });
        const own = new Set((await openStore()).companions.list().map((row) => row.projectId));
        own.add((await openStore()).getAssistant("core")?.projectId ?? null);
        return [
          ...new Set(
            local
              .filter((p) => p.hostId === control.source() && !p.deleted && !own.has(p.id))
              .flatMap((p) => p.roots.map((root) => root.rootPath)),
          ),
        ];
      },
      createSession: async (row, projectId, additionalDirectories, selection) => {
        const ack = assertV4CommandAckOk(
          "createSession",
          await deps.agent.sendConversationCommandV4({
            projectId,
            workspacePath: row.workspacePath,
            envelope: createHostCommandEnvelope({
              type: "createSession",
              clientId: "zbot-companions",
              commandId: "create/" + row.id,
              sessionId: null,
              payload: {
                sessionId: row.reservedSession,
                workspaceId: row.workspacePath,
                additionalDirectories,
                config: {
                  mode: "build",
                  ...(selection
                    ? {
                        provider: selection.providerId,
                        model: selection.modelId,
                        thought: selection.options?.reasoningLevel,
                      }
                    : {}),
                },
              },
            }),
          }),
          "Zbot companion creation",
        );
        if (ack.result?.type !== "createSession" || !ack.result.sessionId)
          throw new Error("zbot.companion.pending");
        return {
          sourceServerId: row.host,
          workspacePath: row.workspacePath,
          sessionId: ack.result.sessionId,
        };
      },
      pause: async (session) => {
        const scope = {
          workspacePath: session.workspacePath,
          workspaceIdentity: session.workspaceIdentity,
        };
        const plans = await deps.agent.listAutomations(scope);
        for (const plan of plans) {
          if (
            plan.enabled &&
            plan.targetTaskId === session.sessionId &&
            resolveWorkspaceKey(plan) === resolveWorkspaceKey(session)
          )
            await deps.agent.setAutomationEnabled({
              ...scope,
              automationId: plan.automationId,
              enabled: false,
            });
        }
      },
    }),
    schedules: createZbotSchedulePort(control),
    dispatch: createZbotDispatch({
      ...control,
      readTree: (hostId) => deps.projects.readTree({ hostId }),
      credentials: deps.credentials,
    }),
    observe: (appControl) =>
      observeZbotCommands(
        appControl,
        () => service,
        (error) =>
          logger.warn(undefined, `zbot delegation not recorded (${(error as Error).name})`),
      ),
    attach(next) {
      handle = next;
      // 从已存在的台账恢复未结工作；未使用过 Zbot 的桌面启动不需要创建数据库或唤起 CLI。
      void access(join(getAppConfigDir(), "zbot.sqlite"))
        .then(
          () => service.resume(),
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          },
        )
        .catch((error) =>
          logger.warn(undefined, `zbot recovery deferred (${(error as Error).name})`),
        );
    },
    dispose() {
      service.dispose();
      scheduleChanges.dispose();
      void store?.then((opened) => opened.close()).catch(() => undefined);
    },
  };
}

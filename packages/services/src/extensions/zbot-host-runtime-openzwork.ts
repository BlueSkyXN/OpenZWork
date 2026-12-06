import { join } from "node:path";
import type { ZCodePluginsListResult } from "@zcode/shared";
import type { CredentialCipher } from "@zcode/shared/credential-security";
import { grantsCover } from "@zcode/shared/extension-host";
import type { AppControlServiceHandle } from "#src/app-control/contract.js";
import { getAppConfigDir, getZCodeDataRootDir } from "#src/paths.js";
import type { IModelSelectionService } from "#src/model-provider/providerFacadeServices.js";
import type { IProjectService } from "#src/project/contract.js";
import type { AutomationRepo } from "#src/session/automationRepo.js";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import type { IZCodeTaskService } from "#src/index.js";
import type { WindowHostExtensions } from "#src/extensions/windowHostExtensions.js";
import { createZbotCompanionManager } from "./zbot-companion-manager-openzwork.js";
import { createNativeZbotDispatch } from "./zbot-native-dispatch-openzwork.js";
import { authorizeZbotSchedule, ZbotScheduleSkipped } from "./zbot-schedule-openzwork.js";

export async function checkZbotCronDispatch(params: {
  enabled: boolean;
  request: { automationId: string; workspacePath: string; targetTaskId?: string };
  companions?: ReturnType<typeof createZbotCompanionManager>;
  repo: AutomationRepo;
  listPlugins: () => Promise<Pick<ZCodePluginsListResult, "plugins">>;
}): Promise<boolean | undefined> {
  if (!params.enabled || !params.request.targetTaskId) return undefined;
  const scope = await params.companions?.scope({
    workspacePath: params.request.workspacePath,
    sessionId: params.request.targetTaskId,
  });
  const ownership = (await params.repo.zbotRoster())
    .plans()
    .find((p) => p.id === params.request.automationId);
  if (ownership && (!ownership.ownerId || ownership.session !== params.request.targetTaskId))
    throw new ZbotScheduleSkipped("定时计划未归属或已更换承接者。");
  return authorizeZbotSchedule(
    params.request,
    {
      dataPath: join(
        getZCodeDataRootDir(),
        "cli",
        "plugins",
        "data",
        "zbot@zcode-plugins-official",
      ),
      grantFile: join(getAppConfigDir(), "extensions", "grants.json"),
    },
    params.listPlugins,
    scope?.kind === "companion" ? scope : undefined,
  );
}

export function createWindowZbotHostHolder() {
  let hasCurrentGrant = async () => false;
  let companions: ReturnType<typeof createZbotCompanionManager> | undefined;
  let dispatch: ReturnType<typeof createNativeZbotDispatch> | undefined;
  let recoverSubscriptions: (() => void) | undefined;

  return {
    localServicesOptions: {
      reserveZbotHandoff: async (
        binding: Parameters<ReturnType<typeof createZbotCompanionManager>["reserveHandoff"]>[0],
        target: Parameters<ReturnType<typeof createZbotCompanionManager>["reserveHandoff"]>[1],
        id: string,
      ) => companions?.reserveHandoff(binding, target, id),
      readZbotScope: async (
        target: Parameters<ReturnType<typeof createZbotCompanionManager>["scope"]>[0],
      ) => companions?.scope(target),
      nativeDispatchPermit: async (
        binding: Parameters<ReturnType<typeof createNativeZbotDispatch>["permit"]>[0],
        job: Parameters<ReturnType<typeof createNativeZbotDispatch>["permit"]>[1],
      ) => (await dispatch?.permit(binding, job)) ?? null,
      hasZbotSessionGrant: () => hasCurrentGrant(),
      onZbotRecoveryReady: (recover: () => void) => {
        recoverSubscriptions = recover;
      },
    },
    projection: async (
      rows: Parameters<ReturnType<typeof createZbotCompanionManager>["projection"]>[0],
    ) => (await companions?.projection(rows)) ?? { plans: [], activity: { bots: [], runs: [] } },
    attach(params: {
      repo: AutomationRepo;
      projects: IProjectService;
      agent: IZCodeAgentService;
      tasks: IZCodeTaskService;
      models: IModelSelectionService;
      cipher: CredentialCipher;
      appControl: () => AppControlServiceHandle | undefined;
      extensions: WindowHostExtensions;
    }) {
      const dataDirectory = async () => params.extensions.readGrantedZbotDirectory();
      hasCurrentGrant = async () => !!(await dataDirectory());
      companions = createZbotCompanionManager({
        budgetFile: join(getAppConfigDir(), "extensions", "zbot-automatic.sqlite"),
        repo: params.repo,
        projects: params.projects,
        agent: params.agent,
        tasks: params.tasks,
        models: params.models,
        cipher: params.cipher,
        cliStorageRoot: join(getZCodeDataRootDir(), "cli"),
        appControl: params.appControl,
        granted: hasCurrentGrant,
        dataDirectory,
      });
      dispatch = createNativeZbotDispatch({
        file: join(getAppConfigDir(), "extensions", "zbot-dispatch.sealed"),
        cipher: params.cipher,
        readTree: () => params.projects.readTree(),
        sourceServerId: () => params.appControl()?.sourceServerId,
        granted: hasCurrentGrant,
        dataDirectory,
        handoff: companions.handoff,
        companionSessions: async () => (await params.repo.zbotRoster()).sessionIds(),
      });
      let zbotGranted = false;
      params.extensions.grantsService.onDynamicGrants()((snapshot) => {
        const granted = grantsCover(
          snapshot.plugins.find((p) => p.pluginId === "zbot@zcode-plugins-official")?.granted ?? [],
          "sessions.write",
        );
        if (granted && !zbotGranted) recoverSubscriptions?.();
        zbotGranted = granted;
      });
      return companions;
    },
    desktopService() {
      if (!dispatch || !companions) throw new Error("Zbot window host is not attached");
      return { dispatchSettings: dispatch.settings, companions: companions.manage };
    },
  };
}

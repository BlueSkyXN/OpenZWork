import { useCallback, useEffect, useRef, useState } from "react";
import type { IZbotService, ZbotOverview, ZbotSessionRef } from "@/zbot-openzwork/contract.js";
import { ensureTaskNavigationWorkspace } from "@/app-shell/taskNavigationWorkspace.js";
import { useServices } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";

import type { ZbotEntryProps } from "@/zbot-openzwork/contract.js";

/**
 * Zbot 服务属于桌面本机 Host：桌面直接用本机服务；手机与网页远控经当前已连接桌面的工作区服务访问。
 * 服务缺失或调用失败（例如远端工作区 Host）时视为不可用，不显示入口。
 */
export function useZbot(target: ZbotEntryProps) {
  const base = useServices();
  const remote = useWorkspaceServices(
    target.isWebRemoteControl ? target.workspacePath : null,
    target.workspaceRemoteSessionId,
    target.workspaceIdentity,
  );
  const accessor = target.isWebRemoteControl ? remote : base;
  const service: IZbotService | undefined = accessor.zbotService;
  const [overview, setOverview] = useState<ZbotOverview | null>(null);

  const latestRequest = useRef<symbol | null>(null);
  const refresh = useCallback(async () => {
    const request = Symbol();
    latestRequest.current = request;
    if (!service) {
      setOverview(null);
      return;
    }
    try {
      const next = await service.getOverview();
      // 旧刷新可能在审批完成、或远控切换 Host 后才返回。成功与失败均只接受当前请求。
      if (request === latestRequest.current) setOverview(next);
    } catch (error) {
      if (request !== latestRequest.current) return;
      logger.warn("[zbot] overview unavailable", error);
      setOverview(null);
    }
  }, [service]);

  useEffect(() => {
    void refresh();
    if (!service) return;
    const subscription = service.onDidChange(() => void refresh());
    return () => {
      latestRequest.current = null;
      subscription.dispose();
    };
  }, [service, refresh]);

  // 启用或停用插件不经过 Zbot 服务的变化事件；插件列表变化时重新读取，侧栏入口随之出现或消失。
  const plugins = usePluginManagementStore((state) => state.plugins);
  useEffect(() => {
    void refresh();
  }, [plugins, refresh]);

  // 模型候选取自与 Zbot 服务同一个 Host：助理会话运行在那里。
  return {
    service,
    companionService: accessor.zbotCompanionService,
    overview,
    refresh,
    modelSelectionService: accessor.modelSelectionService,
    grantService: target.isWebRemoteControl ? undefined : accessor.zbotGrantService,
  };
}

/** 复用自动化页的跨项目导航：激活或打开会话所在工作区，再选中该会话。 */
export function useOpenZbotSession() {
  const tabStore = useTabStoreApi();
  return useCallback(
    (session: ZbotSessionRef) => {
      const tabs = tabStore.getState();
      const result = ensureTaskNavigationWorkspace({
        workspacePath: session.workspacePath,
        ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
        activateTabByPath: tabs.activateTabByPath,
        addLocalWorkspaceTab: (workspacePath) => tabs.addTab(workspacePath),
      });
      if (!result.accepted) return false;
      useZCodeSessionStore
        .getState()
        .setActiveTaskId(session.workspacePath, session.sessionId, session.workspaceIdentity);
      return true;
    },
    [tabStore],
  );
}

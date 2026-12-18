import { useCallback, useEffect, useRef, useState } from "react";
import type { IZbotService, ZbotOverview } from "@/zbot-openzwork/contract.js";
import { useBaseWorkspaceServices, useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";

import type { ZbotEntryProps } from "@/zbot-openzwork/contract.js";

/**
 * Zbot 服务属于桌面本机 Host：桌面直接用本机服务；手机与网页远控经当前已连接桌面的工作区服务访问。
 * 服务缺失或调用失败（例如远端工作区 Host）时视为不可用，不显示入口。
 */
export function useZbot(target: ZbotEntryProps) {
  // Zbot 属于本机 Host，切到 Source Server 时当前工作区服务不提供它。
  const base = useBaseWorkspaceServices();
  const remote = useWorkspaceServices(
    target.isWebRemoteControl ? target.workspacePath : null,
    target.workspaceRemoteSessionId,
    target.workspaceIdentity,
  );
  const accessor = target.isWebRemoteControl ? remote : base;
  const service: IZbotService | undefined = accessor.zbotService;
  const [result, setResult] = useState<{ service: IZbotService; overview: ZbotOverview } | null>(
    null,
  );
  const overview = result && result.service === service ? result.overview : null;

  const latestRequest = useRef<symbol | null>(null);
  const refresh = useCallback(async () => {
    const request = Symbol();
    latestRequest.current = request;
    if (!service) {
      setResult(null);
      return;
    }
    try {
      const next = await service.getOverview();
      // 旧刷新可能在审批完成、或远控切换 Host 后才返回。成功与失败均只接受当前请求。
      if (request === latestRequest.current) setResult({ service, overview: next });
    } catch (error) {
      if (request !== latestRequest.current) return;
      logger.warn("[zbot] overview unavailable", error);
      setResult(null);
    }
  }, [service]);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (!service) return;
      const request = Symbol();
      latestRequest.current = request;
      // Host 写完已回读实际状态。若同期收到变化事件，让更新的一轮刷新拥有最终结果。
      const next = await service.setEnabled(enabled);
      if (request === latestRequest.current) setResult({ service, overview: next });
    },
    [service],
  );

  useEffect(() => {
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
    agentService: accessor.zcodeAgentService,
    taskService: accessor.zcodeTaskService,
    overview,
    refresh,
    setEnabled,
    modelSelectionService: accessor.modelSelectionService,
    grantService: target.isWebRemoteControl ? undefined : accessor.zbotGrantService,
  };
}

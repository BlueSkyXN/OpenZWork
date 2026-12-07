export type {
  IModelSelectionService,
  IZbotService,
  IZbotCompanionService,
  ZbotCompanion,
  ZbotCompanionCreate,
  ZbotChatModelSetting,
  IZbotGrantService,
  ZbotGrantOverview,
  ZbotGrantTarget,
  ZbotAttentionItem,
  ZbotAutomaticUsage,
  ZbotAuxiliaryModelSetting,
  ZbotDelegation,
  ZbotModelSettings,
  ZbotOverview,
  ZbotProfile,
  ZbotSessionRef,
} from "@zcode/services";

/** 侧栏挂载 Zbot 入口时提供的上下文；网页远控经当前已连接桌面的工作区服务访问 Zbot。 */
export interface ZbotEntryProps {
  isWebRemoteControl?: boolean;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

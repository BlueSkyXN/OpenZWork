export type {
  IModelSelectionService,
  IZbotService,
  ZbotDiscussion,
  ZbotDiscussionSource,
  ZbotDiscussionTarget,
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
  ZbotDeliveryFile,
  ZbotDeliveryFiles,
  ZbotModelSettings,
  ZbotOverview,
  ZbotSoul,
  ZbotSessionRef,
} from "@zcode/services";

/** 侧栏挂载 Zbot 入口时提供的上下文；网页远控经当前已连接桌面的工作区服务访问 Zbot。 */
export interface ZbotEntryProps {
  isWebRemoteControl?: boolean;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

/** 会话选择由项目侧栏提交，只有实际打开才收起助理面板。 */
export type ZbotTaskNavigation = (
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
) => Promise<{ status: "opened" | "unavailable"; reason?: string }>;

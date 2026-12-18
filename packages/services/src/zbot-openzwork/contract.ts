import type { Event } from "@zcode/rpc";
import type { ZbotDiscussionPort } from "./discussion-contract.js";
import type { ZbotSessionRef } from "./session-contract.js";
import type { ModelSelection } from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";

/** 随包 Zbot 插件：只作启用开关与岗位模板的载体。全仓只在这里写这个 ID。 */
export { ZBOT_PLUGIN_ID } from "@zcode/shared";

export * from "./discussion-contract.js";
export type { ZbotSessionRef } from "./session-contract.js";

/**
 * 委托的状态只来自目标命令的执行事实：
 * pending 是已接纳或接纳未知、尚未观察到执行；其余与 session-control 的操作状态一致。
 */
export type ZbotDelegationStatus =
  | "pending"
  | "running"
  | "needs_attention"
  | "completed"
  | "failed"
  | "interrupted";

export const ZBOT_OPEN_STATUSES: readonly ZbotDelegationStatus[] = [
  "pending",
  "running",
  "needs_attention",
];

export interface ZbotAttention {
  kind: "approval" | "question";
  message?: string;
}

export interface ZbotDelegation {
  id: string;
  assistantId: string;
  target: ZbotSessionRef;
  title: string;
  commandId: string;
  kind: "create" | "send";
  status: ZbotDelegationStatus;
  attention?: ZbotAttention;
  /** 返工时引用的原委托。 */
  revisionOf?: string;
  createdAt: number;
  settledAt?: number;
  /** 完成时该会话最新答复的预览，长度有上限。 */
  preview?: string;
}

/** 待本人处理：委托目标的审批或提问，以及其他需要处理的本机会话。 */
export interface ZbotAttentionItem {
  session: ZbotSessionRef;
  title: string;
  delegationId?: string;
  attention?: ZbotAttention;
}

export interface ZbotCore {
  workspacePath: string;
  projectId: string;
  session?: ZbotSessionRef;
}

export interface ZbotOverview {
  enabled: boolean;
  /** 已就绪并绑定会话的侧栏入口，不包含目录授权和工作区配置。 */
  companions?: Array<{ name: string; session: ZbotSessionRef }>;
  /** 未启用时为 null。 */
  core: ZbotCore | null;
  /** 未结束的委托在前，其后是最近结束的委托。 */
  delegations: ZbotDelegation[];
  attention: ZbotAttentionItem[];
}

/** 工作台仅携带可预览文件的元数据。文件仍由既有工作区文件服务读取。 */
export interface ZbotDeliveryFile {
  source: "assistant" | "delegation";
  title: string;
  session: ZbotSessionRef;
  path: string;
  relativePath: string;
  size: number;
  modifiedAt: number;
}

export interface ZbotDeliveryFiles {
  files: ZbotDeliveryFile[];
  partial: boolean;
}

export interface ZbotRevisionInput {
  delegationId: string;
  text: string;
  requestId: string;
}

export interface ZbotRevisionResult {
  admission: "accepted" | "rejected" | "unknown";
  delegationId?: string;
  reason?: string;
}

export interface ZbotStartInput {
  prompt: string;
  /** 重试时复用；同一请求只创建一条核心会话。 */
  requestId: string;
}

export interface ZbotStartResult {
  creation: "created" | "existing" | "rejected" | "unknown";
  session?: ZbotSessionRef;
  reason?: string;
}

/**
 * 助理的 soul：工作区根目录的 SOUL.md，每轮由插件 Hook 附加给对话；本人或助理都可以改。
 * name 是小 bot 在名册里的名字（核心为空）。revision 是名字与内容的哈希，保存时核对。
 */
export interface ZbotSoul {
  name: string;
  content: string;
  revision: string;
}

export interface ZbotSoulSaveInput {
  assistantId: string;
  /** 只对小 bot 生效。 */
  name?: string;
  content: string;
  /** 读取时拿到的修订号；与当前不一致（例如助理刚改过）时返回 conflict，不覆盖。 */
  revision: string;
}

export interface ZbotSoulSaveResult {
  status: "saved" | "conflict";
  soul: ZbotSoul;
}

/** 对话模型：继承桌面默认模型，或自定义模型与思考强度。 */
export type ZbotChatModelSetting =
  | { mode: "inherit-default" }
  | { mode: "inherit-core" }
  | { mode: "custom"; selection: ModelSelection };

/** 后台记忆与上下文压缩：继承全局设置、使用助理的对话模型（即会话模型），或自定义。 */
export type ZbotAuxiliaryModelSetting =
  | { mode: "inherit-global" }
  | { mode: "chat" }
  | { mode: "custom"; selection: ModelSelection };

export interface ZbotModelSettings {
  chat: ZbotChatModelSetting;
  memory: ZbotAuxiliaryModelSetting;
  compaction: ZbotAuxiliaryModelSetting;
}

export const DEFAULT_ZBOT_MODEL_SETTINGS: ZbotModelSettings = {
  chat: { mode: "inherit-default" },
  memory: { mode: "inherit-global" },
  compaction: { mode: "inherit-global" },
};

export interface ZbotModelSettingsSaveInput {
  assistantId: string;
  settings: ZbotModelSettings;
}

/** 自动运行（结果唤醒与助理定时）共用的安全阀。结果回流始终开启，没有开关。 */
export interface ZbotAutomaticSettings {
  dailyLimit: number;
  minimumIntervalMinutes: number;
}

export interface ZbotAutomaticUsage extends ZbotAutomaticSettings {
  day: string;
  used: number;
  skipped: Array<{ at: number; label: string; reason: "limit" | "interval" | "disabled" }>;
}

export interface IZbotService extends ZbotDiscussionPort {
  getOverview(): Promise<ZbotOverview>;
  /** 从已绑定的专属目录和近期完成的委托读取，不接收调用方指定的目录。 */
  listDeliveryFiles(): Promise<ZbotDeliveryFiles>;
  /** 设置 → Zbot 的启用开关：写入随包插件的用户级启用状态，返回写入后的总览。 */
  setEnabled(enabled: boolean): Promise<ZbotOverview>;
  /** 启用时确保核心助理的专属工作区与项目存在；已有核心会话时一并返回，供标准会话界面打开。 */
  openCore(): Promise<ZbotCore>;
  /** 还没有核心会话时，用本人的第一条消息在专属项目中创建它；已有时直接返回。 */
  startCore(input: ZbotStartInput): Promise<ZbotStartResult>;
  /** 引用某次交付要求返工：向原会话提交，记为新的委托。 */
  requestRevision(input: ZbotRevisionInput): Promise<ZbotRevisionResult>;
  getSoul(assistantId: string): Promise<ZbotSoul>;
  saveSoul(input: ZbotSoulSaveInput): Promise<ZbotSoulSaveResult>;
  getModelSettings(assistantId: string): Promise<ZbotModelSettings>;
  /** 整份保存；对话模型的变化随即交给助理会话（会话未加载时在下次加载时切换）。 */
  saveModelSettings(input: ZbotModelSettingsSaveInput): Promise<ZbotModelSettings>;
  getAutomaticUsage(): Promise<ZbotAutomaticUsage>;
  updateAutomaticSettings(input: Partial<ZbotAutomaticSettings>): Promise<ZbotAutomaticUsage>;
  /** 委托、待处理事项或启用状态变化。 */
  readonly onDidChange: Event<void>;
}

export const IZbotService = createServiceDescriptor<IZbotService>("zbot");

export * from "#src/zbot-openzwork/grant-contract.js";

import { z } from "zod";

export const appToolSearchModeSchema = z.enum(["auto", "local", "off"]);
export type AppToolSearchMode = z.infer<typeof appToolSearchModeSchema>;
/**
 * App 设置缺省的 ToolSearch 模式：设置 schema、Host 偏好响应与设置页初始显示都读这一处。
 * 独立 CLI 不读 App 设置，默认值另行定义；旧 Host 协议响应缺字段时仍按 off 解析。
 */
export const DEFAULT_APP_TOOL_SEARCH_MODE: AppToolSearchMode = "off";

export const APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL = "settings:app-runtime-preferences";
export const ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV = "ZCODE_E2E_ASK_USER_QUESTION_CLOCK_SCALE";

export const appRuntimePreferencesChangedBroadcastPayloadSchema = z
  .object({
    askUserQuestionAutoResolutionEnabled: z.boolean(),
    modelIoFullRetentionEnabled: z.boolean().default(false),
    pluginAutoRecommendationEnabled: z.boolean().default(false),
  })
  .strict();

export type AppRuntimePreferencesChangedBroadcastPayload = z.infer<
  typeof appRuntimePreferencesChangedBroadcastPayloadSchema
>;

// OpenZWork(OZ-F020)：会话标题策略。缺席或 auto 与改动前相同。
export const titleGenerationStrategySchema = z.enum(["auto", "first_input", "off"]);
export type TitleGenerationStrategy = z.infer<typeof titleGenerationStrategySchema>;

// OpenZWork(OZ-F019)：设备设置、协议与独立 Runtime 使用相同的限额。未授权额外调用时保持零预算。
export const compactionStrategySchema = z.enum(["standard", "semantic-reconstruction"]);
export const reconstructionOptionsSchema = z
  .object({
    retention: z.enum(["compact", "balanced", "high", "adaptive"]).optional(),
    recall: z.enum(["off", "explicit", "auto"]).optional(),
    tools: z.enum(["minimal", "smart", "detailed", "full"]).optional(),
    review: z.enum(["off", "auto", "always"]).optional(),
    maxTokens: z.number().int().min(0).max(10_000_000).optional(),
    extraRequests: z.number().int().min(0).max(8).optional(),
    background: z.boolean().optional(),
    startPercent: z.union([z.literal(0), z.number().int().min(40).max(90)]).optional(),
    parallel: z.boolean().optional(),
    concurrency: z.number().int().min(1).max(8).optional(),
  })
  .strict();
export type ReconstructionOptions = z.infer<typeof reconstructionOptionsSchema>;
export const DEFAULT_RECONSTRUCTION_OPTIONS: Readonly<Required<ReconstructionOptions>> = {
  retention: "adaptive",
  recall: "explicit",
  tools: "smart",
  review: "auto",
  maxTokens: 0,
  extraRequests: 0,
  background: false,
  startPercent: 0,
  parallel: false,
  concurrency: 2,
};

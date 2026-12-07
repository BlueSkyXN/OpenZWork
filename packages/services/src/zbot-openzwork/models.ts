import { completeNewModelSelection, type ModelSelectionView } from "@zcode/provider";
import { modelSelectionSchema, type ModelSelection } from "@zcode/shared";
import { z } from "zod";
import {
  DEFAULT_ZBOT_MODEL_SETTINGS,
  type ZbotAuxiliaryModelSetting,
  type ZbotModelSettings,
} from "#src/zbot-openzwork/contract.js";

const auxiliarySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit-global") }).strict(),
  z.object({ mode: z.literal("chat") }).strict(),
  z.object({ mode: z.literal("custom"), selection: modelSelectionSchema }).strict(),
]);

/** 助理模型设置的唯一校验：保存入口按它拒绝非法输入，读取时非法值按默认处理。 */
export const zbotModelSettingsSchema = z
  .object({
    chat: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("inherit-default") }).strict(),
      z.object({ mode: z.literal("inherit-core") }).strict(),
      z.object({ mode: z.literal("custom"), selection: modelSelectionSchema }).strict(),
    ]),
    memory: auxiliarySchema,
    compaction: auxiliarySchema,
  })
  .strict();

export function parseStoredModelSettings(raw: unknown): ZbotModelSettings {
  if (typeof raw !== "string" || !raw) return DEFAULT_ZBOT_MODEL_SETTINGS;
  try {
    const parsed = zbotModelSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : DEFAULT_ZBOT_MODEL_SETTINGS;
  } catch {
    return DEFAULT_ZBOT_MODEL_SETTINGS;
  }
}

export function parseStoredSelection(raw: unknown): ModelSelection | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = modelSelectionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function sameSelection(a: ModelSelection | undefined, b: ModelSelection | undefined) {
  return (
    a?.providerId === b?.providerId &&
    a?.modelId === b?.modelId &&
    a?.options?.reasoningLevel === b?.options?.reasoningLevel
  );
}

/** 自定义的模型仍在可见模型中时可用；档位不属于该模型时改用它的最高档（与新选模型的预选一致）。 */
function usableSelection(
  view: ModelSelectionView,
  selection: ModelSelection,
): ModelSelection | undefined {
  const model = view.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!model) return undefined;
  const level = selection.options?.reasoningLevel;
  if (level && model.config.optionSpecs.reasoningLevel.values.includes(level)) return selection;
  return completeNewModelSelection(view, selection);
}

/** 对话模型的生效值：可用的自定义模型，否则桌面默认模型；都没有时为 undefined。 */
export function effectiveChatModel(
  settings: ZbotModelSettings,
  view: ModelSelectionView,
  core?: ZbotModelSettings,
): ModelSelection | undefined {
  const chat = settings.chat.mode === "inherit-core" ? core?.chat : settings.chat;
  if (chat?.mode === "custom") {
    const custom = usableSelection(view, chat.selection);
    if (custom) return custom;
  }
  return view.preferredSelection;
}

/**
 * 后台记忆或压缩的覆盖值：undefined 表示沿用全局设置；null 表示会话模型（即助理的对话模型）。
 * 自定义值原样交给 CLI，由它按模型元数据校验并在不可用时回退会话模型。
 */
export function auxiliaryOverride(
  setting: ZbotAuxiliaryModelSetting,
): ModelSelection | null | undefined {
  if (setting.mode === "inherit-global") return undefined;
  if (setting.mode === "chat") return null;
  return setting.selection;
}

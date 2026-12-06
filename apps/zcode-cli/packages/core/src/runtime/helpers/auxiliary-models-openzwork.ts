import type { Model } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRuntimeModel } from "../methods/runtime-model.js";

export type AuxiliaryModelPurpose = "memory" | "compaction";

export interface ConfiguredAuxiliaryModel {
  model: Model;
  /** 用户为这项后台工作选定的思考强度；不属于该模型的档位时不返回。 */
  reasoningLevel?: string;
}

/**
 * OpenZWork(OZ-F016)：Host 为后台记忆或上下文压缩指定的模型。
 * 未指定、指定为会话模型或无法创建时返回 undefined，调用方沿用原来的会话模型。
 */
export function configuredAuxiliaryModel(
  runtime: AgentRuntimeInternal,
  purpose: AuxiliaryModelPurpose,
): ConfiguredAuxiliaryModel | undefined {
  const selection = runtime.config.auxiliaryModels?.[purpose];
  if (!selection) return undefined;
  try {
    const model = createRuntimeModel(runtime, { selection });
    const level = selection.options?.reasoningLevel;
    return {
      model,
      ...(level && model.optionSpecs.reasoningLevel.values.includes(level)
        ? { reasoningLevel: level }
        : {}),
    };
  } catch (error) {
    runtime.logger?.warn("Auxiliary model unavailable; using the session model", {
      purpose,
      providerId: selection.providerId,
      modelId: selection.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

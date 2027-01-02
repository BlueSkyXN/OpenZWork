import type { ModelSelection, SessionTitleSource } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { AgentRuntimeConfig } from "../../types.js";
import { createRuntimeModel } from "../../methods/runtime-model.js";
import { titleFromInput } from "../project.js";
import type { ResolvedTitleGenerationModel, TitleGenerationStrategy } from "./contract.js";

export type { ResolvedTitleGenerationModel, TitleGenerationStrategy } from "./contract.js";

/**
 * OpenZWork(OZ-F020)：Host 为会话标题 sidecar 指定的模型。
 * 未指定或无法创建时回退会话当前模型。
 */
export function resolveTitleGenerationModel(
  runtime: AgentRuntimeInternal,
): ResolvedTitleGenerationModel {
  const custom = runtime.config.titleGeneration?.modelSelection;
  const session = runtime.getSessionModelSelection();
  if (!custom) return { selection: session };
  try {
    const model = createRuntimeModel(runtime, { selection: custom });
    const level = custom.options?.reasoningLevel;
    return {
      selection: custom,
      ...(level && model.optionSpecs.reasoningLevel.values.includes(level)
        ? { reasoningLevel: level }
        : {}),
    };
  } catch (error) {
    runtime.logger?.warn("Title generation model unavailable; using the session model", {
      providerId: custom.providerId,
      modelId: custom.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { selection: session };
  }
}

export function isTitleGenerationSidecarEnabled(
  titleGeneration: AgentRuntimeConfig["titleGeneration"],
): boolean {
  if (!titleGeneration) return false;
  if (titleGeneration.enabled === false) return false;
  return titleGeneration.strategy !== "first_input" && titleGeneration.strategy !== "off";
}

export function toTitleGenerationRuntimeConfig(input: {
  automationDisabled?: boolean;
  strategy?: TitleGenerationStrategy;
  modelSelection?: ModelSelection | null;
}): NonNullable<AgentRuntimeConfig["titleGeneration"]> {
  if (input.automationDisabled) return { enabled: false };
  if (input.strategy === "first_input" || input.strategy === "off") {
    return { enabled: false, strategy: input.strategy };
  }
  return input.modelSelection ? { modelSelection: input.modelSelection } : {};
}

export function initialPersistedSessionTitle(
  strategy: TitleGenerationStrategy | undefined,
  input: string,
): { title: string; titleSource: SessionTitleSource } {
  if (strategy === "off") return { title: "", titleSource: "default" };
  return { title: titleFromInput(input), titleSource: "first_input" };
}

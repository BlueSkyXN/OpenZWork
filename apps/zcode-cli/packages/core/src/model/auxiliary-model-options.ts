import type { Model, ModelOptions } from "@zcode/contracts";

const AUXILIARY_MAX_OUTPUT_TOKENS = 5_000;

/**
 * 辅助调用统一使用公开档位的最低项，并限制输出预算；档位顺序来自 Model Config，
 * 不能再按 disabled/off 等名字推断协议行为。
 */
export function auxiliaryModelOptions(model: Model, reasoningLevel?: string): Required<ModelOptions> {
  const levels = model.optionSpecs.reasoningLevel.values;
  return {
    // OpenZWork(OZ-F016)：用户为后台工作选定、且属于该模型的思考强度优先；否则沿用最低档。
    reasoningLevel: reasoningLevel && levels.includes(reasoningLevel) ? reasoningLevel : levels[0]!,
    maxOutputTokens: Math.min(AUXILIARY_MAX_OUTPUT_TOKENS, model.optionSpecs.maxOutputTokens.max),
  };
}

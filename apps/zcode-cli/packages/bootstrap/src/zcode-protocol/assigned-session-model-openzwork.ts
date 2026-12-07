// OpenZWork(OZ-F015)：Host 交给会话的模型（Zbot 助理的对话模型，docs/specs/zbot-openzwork.md「助理的模型」）。
// 会话未加载时 Host 无法下发切换命令，改由运行时偏好带来，冷恢复出原选择后在这里切换一次。
import type { Logger, ModelSelection } from "@zcode/contracts";
import { runSessionModelConfigMutation } from "../zcode-protocol-v4/model-config-mutation.js";
import type { ZCodeProtocolSessionRecord } from "./server-types.js";

/**
 * 与 switchModelConfig 相同的切换语义：同值不动；跨模型时整份选择一次写入，随后发布 ModelSelected，
 * 投影的模型配置与会话里的模型变化标记都依赖这条事件。切换失败只记录，会话保持恢复出的原选择。
 */
export async function applyAssignedSessionModel(
  record: Pick<ZCodeProtocolSessionRecord, "app" | "assignedModel" | "traceContext">,
  logger?: Pick<Logger, "warn">,
): Promise<void> {
  const assigned = record.assignedModel;
  if (!assigned) return;
  delete record.assignedModel;
  const target: ModelSelection = {
    providerId: assigned.providerId,
    modelId: assigned.modelId,
    ...(assigned.options ? { options: assigned.options } : {}),
  };
  try {
    await runSessionModelConfigMutation(record.app, async () => {
      const previous = record.app.runtime.getSessionModelSelection();
      const level = target.options?.reasoningLevel;
      if (
        previous?.providerId === target.providerId &&
        previous.modelId === target.modelId &&
        (!level || previous.options?.reasoningLevel === level)
      )
        return;
      const result = await record.app.setModel(target);
      const actual = level || result.thoughtLevel || record.app.getThoughtLevel();
      await record.app.runtime.emitModelSelected({
        modelSelection: {
          providerId: target.providerId,
          modelId: target.modelId,
          ...(actual ? { options: { ...target.options, reasoningLevel: actual } } : {}),
        },
        ...(actual ? { effectiveReasoningLevel: actual } : {}),
        previousModelSelection: previous ?? null,
        supportedThoughtLevels: record.app.listThoughtLevels(),
        traceContext: record.traceContext,
      });
    });
  } catch (error) {
    logger?.warn("Assigned session model unavailable; keeping the restored model", {
      providerId: target.providerId,
      modelId: target.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

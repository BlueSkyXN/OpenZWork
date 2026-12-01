import type { AssistantState, SendIntent } from "./contract.js";

/** 已保存的输入收到未知回执后，重试沿用相同的 requestId 和目标。 */
export function pendingInputForRetry(state: AssistantState): SendIntent | null {
  return state.pending;
}

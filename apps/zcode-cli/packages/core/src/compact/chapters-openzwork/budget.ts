import type { ReconstructionOptions } from "@zcode/shared";
import { settingsFor } from "./segments.js";

// 常规选材和修订补偿共用同一档位上限。手动预算只能收紧窗口占比。
const tiers = {
  compact: [0.13, 0.18],
  balanced: [0.24, 0.3],
  adaptive: [0.3, 0.35],
  high: [0.52, 0.55],
} as const;
export function windowLimit(threshold: number, options?: ReconstructionOptions) {
  const { retention, maxTokens } = settingsFor(options);
  return Math.max(0, Math.floor(Math.min(threshold * tiers[retention][1], maxTokens || Infinity)));
}
export function chapterTarget(
  before: number,
  threshold: number,
  options?: ReconstructionOptions,
): number {
  if (!Number.isFinite(before) || !Number.isFinite(threshold)) return 0;
  const [historyRatio] = tiers[settingsFor(options).retention];
  return Math.max(0, Math.min(Math.floor(before * historyRatio), windowLimit(threshold, options)));
}

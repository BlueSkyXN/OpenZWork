import { zcodeAutomationScheduleRuleSchema } from "@zcode/shared";

const units = {
  minute: "minute",
  hourly: "hour",
  daily: "day",
  weekly: "week",
  monthly: "month",
  yearly: "year",
} as const;

/** 核心和名册使用同一个日程投影，语言格式由面板决定。历史损坏的规则仍展示原 cron。 */
export function zbotScheduleSummary(
  cron: string,
  stored: unknown,
  recurring: boolean,
  maxRuns?: number | null,
) {
  const frequency = cron;
  if (!recurring && (maxRuns ?? 1) <= 1) return { frequency, oneShot: true };
  let value = stored;
  if (typeof stored === "string") {
    try {
      value = JSON.parse(stored);
    } catch {
      return { frequency };
    }
  }
  const parsed = zcodeAutomationScheduleRuleSchema.safeParse(value);
  return parsed.success
    ? { frequency, cadence: { interval: parsed.data.interval, unit: units[parsed.data.unit] } }
    : { frequency };
}

import { CronPattern } from "croner";
import type { ZCodeAutomationCreateParams, ZCodeAutomationUpdateParams } from "@zcode/shared";

type Timing = ZCodeAutomationUpdateParams | ZCodeAutomationCreateParams;
type Owner = { workspacePath: string; workspaceIdentity?: string; targetTaskId?: string };
export type AdjustZbotSchedule = <T extends Timing>(owner: Owner, input: T) => Promise<T>;

function allowed(flags: number[]) {
  return flags.flatMap((yes, n) => (yes ? [n] : []));
}

function subset(values: number[], separation: number, wrap: number, adjacent: boolean) {
  const selected: number[] = [];
  for (const n of values)
    if (!selected.length || n - selected[selected.length - 1]! >= separation) selected.push(n);
  if (
    adjacent &&
    selected.length > 1 &&
    wrap + selected[0]! - selected[selected.length - 1]! < separation
  )
    selected.pop();
  return selected;
}

/** 普通 cron 只收窄允许的时段。工作日或指定小时的任务不能因最短间隔扩展到全天。 */
export function normalizeZbotSchedule<T extends Timing>(input: T, minimum: number): T {
  if ("relativeDelayMinutes" in input && input.relativeDelayMinutes !== undefined) {
    return Number.isInteger(input.relativeDelayMinutes) &&
      input.relativeDelayMinutes > 0 &&
      input.relativeDelayMinutes < minimum
      ? { ...input, relativeDelayMinutes: minimum }
      : input;
  }
  const unit = input.intervalUnit ?? input.scheduleRule?.unit;
  const interval = input.interval ?? input.scheduleRule?.interval;
  if (unit && interval !== undefined) {
    if (!Number.isInteger(interval)) return input;
    const gap = unit === "minute" ? interval : unit === "hourly" ? interval * 60 : Infinity;
    if (gap < 1 || gap >= minimum) return input;
    if (input.scheduleRule)
      return {
        ...input,
        scheduleRule: { ...input.scheduleRule, unit: "minute", interval: minimum },
      };
    return { ...input, intervalUnit: "minute", interval: minimum };
  }
  if (!input.cronExpr) return input;
  const fields = input.cronExpr.trim().split(/\s+/);
  if (fields.length < 5 || fields.length > 7) return input;
  const index = fields.length === 5 ? 0 : 1;
  const pattern = new CronPattern(input.cronExpr);
  const mins = allowed(pattern.minute),
    hours = allowed(pattern.hour),
    secs = allowed(pattern.second);
  // 每 N 分钟的全天计划由上游的分钟规则计时，保留跨小时的精确间隔。
  if (
    fields.length === 5 &&
    fields.slice(1).every((field) => field === "*") &&
    /^(?:\*|\*\/\d+)$/.test(fields[0]!)
  ) {
    const interval = Number(fields[0]!.split("/")[1] ?? 1);
    if (interval >= minimum) return input;
    return {
      ...input,
      cronExpr: minimum < 60 ? "*/" + minimum + " * * * *" : "* * * * *",
      scheduleRule: { unit: "minute", interval: minimum, hour: 0, minute: 0, anchorAt: Date.now() },
    };
  }
  if (mins.length === 1 && hours.length === 1 && secs.length === 1) return input;
  const selectedHours = minimum > 60 ? subset(hours, Math.ceil(minimum / 60), 24, true) : hours;
  const consecutive =
    selectedHours.some((h, i) => i > 0 && h - selectedHours[i - 1]! === 1) ||
    (selectedHours[0] === 0 && selectedHours.at(-1) === 23);
  const selectedMinutes = subset(mins, minimum, 60, consecutive);
  if (
    selectedMinutes.length === mins.length &&
    selectedHours.length === hours.length &&
    secs.length === 1
  )
    return input;
  if (index) fields[0] = String(secs[0]);
  fields[index] = selectedMinutes.join(",");
  fields[index + 1] = selectedHours.join(",");
  return { ...input, cronExpr: fields.join(" ") };
}

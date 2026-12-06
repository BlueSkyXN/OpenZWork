import { z } from "zod";

export const zbotRunLimitsSchema = z.strictObject({
  daily: z.number().int().min(1),
  minutes: z.number().int().min(1).max(200),
});
export type ZbotRunLimits = z.infer<typeof zbotRunLimitsSchema>;
export const zbotUsageSchema = zbotRunLimitsSchema.extend({
  day: z.string(),
  count: z.number().int().nonnegative(),
  skipped: z.array(z.strictObject({ kind: z.string(), label: z.string(), at: z.number() })).max(30),
});
export type ZbotUsage = z.infer<typeof zbotUsageSchema>;
export const zbotOverviewSchema = z.strictObject({
  usage: zbotUsageSchema,
  tokens: z.number().nonnegative().nullable(),
  plans: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      owner: z.string(),
      frequency: z.string(),
      status: z.string(),
      next: z.number().nullable(),
      enabled: z.boolean(),
    }),
  ),
});
export type ZbotOverview = z.infer<typeof zbotOverviewSchema>;

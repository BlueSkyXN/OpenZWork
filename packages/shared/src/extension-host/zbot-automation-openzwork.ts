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
export const zbotCompanionActivitySchema = z.strictObject({
  bots: z
    .array(
      z.strictObject({
        id: z.string(),
        name: z.string(),
        session: z.string(),
        waiting: z.boolean(),
      }),
    )
    .max(10),
  runs: z
    .array(
      z.strictObject({
        id: z.string(),
        name: z.string(),
        session: z.string(),
        status: z.enum(["completed", "interrupted", "failed"]),
        at: z.number(),
      }),
    )
    .max(100),
});
export type ZbotCompanionActivity = z.infer<typeof zbotCompanionActivitySchema>;
export const zbotOverviewSchema = z.strictObject({
  usage: zbotUsageSchema,
  tokens: z.number().nonnegative().nullable(),
  plans: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      owner: z.string(),
      managedByRoster: z.boolean().optional(),
      frequency: z.string(),
      cadence: z
        .strictObject({
          interval: z.number().int().positive(),
          unit: z.enum(["minute", "hour", "day", "week", "month", "year"]),
        })
        .optional(),
      oneShot: z.boolean().optional(),
      status: z.string(),
      next: z.number().nullable(),
      enabled: z.boolean(),
    }),
  ),
});
export type ZbotOverview = z.infer<typeof zbotOverviewSchema>;

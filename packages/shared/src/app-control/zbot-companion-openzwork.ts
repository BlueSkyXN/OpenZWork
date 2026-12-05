import { z } from "zod";
export const zbotBindingSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  access: z.enum(["read", "write"]),
});
export const zbotRuntimeScopeSchema = z.strictObject({
  kind: z.enum(["core", "companion"]),
  active: z.boolean(),
  instruction: z.string(),
  bindings: z.array(zbotBindingSchema).max(8),
});
export type ZbotRuntimeScope = z.infer<typeof zbotRuntimeScopeSchema>;

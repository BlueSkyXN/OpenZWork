import { z } from "zod";

export const zbotDispatchScopeSchema = z.strictObject({
  action: z.enum(["createSession", "sendToSession"]),
  target: z.string().min(1).max(4096),
  prompt: z.string().min(1).max(16000).optional(),
});
export type ZbotDispatchScope = z.infer<typeof zbotDispatchScopeSchema>;
export const zbotDispatchPolicySchema = z.strictObject({
  revision: z.string().uuid(),
  source: z.strictObject({ sessionId: z.string().min(1), workspacePath: z.string().min(1) }),
  jobs: z.array(zbotDispatchScopeSchema).max(100),
});
export type ZbotDispatchPolicy = z.infer<typeof zbotDispatchPolicySchema>;
export const zbotDispatchChangeSchema = z.strictObject({
  sourceId: z.string().min(1),
  revision: z.string().uuid().nullable(),
  jobs: z.array(zbotDispatchScopeSchema).max(100),
});
export type ZbotDispatchChange = z.infer<typeof zbotDispatchChangeSchema>;
export interface ZbotDispatchSettings {
  sourceId: string | null;
  revision: string | null;
  jobs: ZbotDispatchScope[];
  projects: { id: string; name: string }[];
  sessions: { id: string; name: string }[];
}

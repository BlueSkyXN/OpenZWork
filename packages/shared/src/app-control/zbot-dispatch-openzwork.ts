import { z } from "zod";
import {
  appCreateSessionInputSchema,
  appSendToSessionInputSchema,
} from "@zcode/session-control/contracts";

export const zbotDispatchCheckMethod = "appControl/checkZbotDispatch" as const;
export const zbotDispatchJobSchema = z.strictObject({
  action: z.enum(["createSession", "sendToSession"]),
  target: z.string().min(1).max(4096),
  prompt: z.string().min(1),
  model: z.string().min(1).optional(),
});
export type ZbotDispatchJob = z.infer<typeof zbotDispatchJobSchema>;
export const zbotDispatchCheckSchema = z.strictObject({
  callerSessionId: z.string().min(1).max(4096),
  callId: z.string().min(1).max(4096),
  turnId: z.string().min(1).max(4096).optional(),
  job: zbotDispatchJobSchema,
});
export const zbotDispatchPermitSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const zbotDispatchReplySchema = z.strictObject({
  permit: zbotDispatchPermitSchema.nullable(),
});

/** 仅识别工具面已校验的本机新建和续办。目标会话自行决定后续工作的权限。 */
export function zbotDispatchJob(
  tool: string,
  input: unknown,
  hostId: string,
): ZbotDispatchJob | null {
  if (tool === "CreateSession") {
    const parsed = appCreateSessionInputSchema.tool.safeParse(input);
    if (
      !parsed.success ||
      (parsed.data.project.sourceServerId && parsed.data.project.sourceServerId !== hostId)
    )
      return null;
    return {
      action: "createSession",
      target: parsed.data.project.projectId,
      prompt: parsed.data.prompt,
      ...(parsed.data.model ? { model: parsed.data.model } : {}),
    };
  }
  if (tool === "SendToSession") {
    const parsed = appSendToSessionInputSchema.tool.safeParse(input);
    if (parsed.success)
      return { action: "sendToSession", target: parsed.data.sessionId, prompt: parsed.data.prompt };
  }
  return null;
}

import { z } from "zod";
export const zbotBindingSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  access: z.enum(["read", "write"]),
});
export const zbotRuntimeScopeSchema = z.strictObject({
  kind: z.enum(["core", "companion"]),
  active: z.boolean(),
  inactiveReason: z.enum(["removed", "disabled", "paused", "revoked", "creating"]).optional(),
  instruction: z.string(),
  bindings: z.array(zbotBindingSchema).max(8),
});
export type ZbotRuntimeScope = z.infer<typeof zbotRuntimeScopeSchema>;

/** Host 已在传输前拒绝输入，可以安全结束委托并退回预占。 */
export class ZbotInputRejected extends Error {}

export function zbotInactiveMessage(reason: ZbotRuntimeScope["inactiveReason"]) {
  switch (reason) {
    case "removed":
      return "小 bot 已移除，请在桌面选择其他承接者。";
    case "disabled":
      return "请在桌面启用小 bot 实验开关。";
    case "paused":
      return "小 bot 已暂停，请在桌面恢复后发送。";
    case "revoked":
      return "请在桌面启用 Zbot 并授予会话权限。";
    case "creating":
      return "请在桌面完成小 bot 创建后再发送。";
    default:
      return "小 bot 当前不可用，请在桌面核对岗位与授权。";
  }
}

/** 原生设置错误跨 RPC 后仍以 code 选择当前界面语言。 */
export function zbotSettingsError(key: string, message: string) {
  return Object.assign(new Error(message), { code: "zbot.settings.error." + key });
}

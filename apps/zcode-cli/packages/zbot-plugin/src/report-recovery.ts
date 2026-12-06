import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { ReportBatch } from "./contract.js";
import { inputDigest } from "./requests.js";

export const needsReportDecision = (report: ReportBatch) =>
  report.attempt !== "not-sent" && report.rejected === true;

// V4 输入在进入队列或启动回合前返回的拒绝码，以及重启或取消丢弃未进对话记录的排队输入。未知码保留给本人处理。
const admissionRejections = new Set([
  "modelUnavailable",
  "restoreWarning",
  "activePrompt",
  "proto.invalidPayload",
  "proto.payloadTooLarge",
  "fault.command.inputRejected",
  "fault.command.inputCancelled",
  "fault.command.inputDiscardedOnRestart",
  "guard.actionUnavailable",
]);

export const isAdmissionRejection = (reason?: string) =>
  typeof reason === "string" && admissionRejections.has(reason);

export const reportCommandId = (extensionId: string | undefined, requestId: string) =>
  "app-control-" +
  inputDigest(
    JSON.stringify([
      "local:client:extension:" + (extensionId || "zbot@zcode-plugins-official"),
      requestId,
    ]),
  );

/** 已落盘的批次只有 requestId。AppControl 的本机扩展身份跨 Host 代际稳定。 */
export async function inspectReport(ctx: ExtensionContext, report: ReportBatch) {
  const commandId = reportCommandId(ctx.extension?.id, report.requestId);
  const result = await ctx.sessions.waitSessions({
    operations: [{ sessionId: report.brainId, commandId }],
    mode: "all",
    timeoutMs: 0,
  });
  const observation = result.operations.find(
    ({ operation }) =>
      operation.commandId === commandId &&
      operation.sessionId === report.brainId &&
      operation.session?.kind === "app" &&
      (operation.session.sourceServerId ?? "local") === "local",
  );
  if (observation) {
    switch (observation.status) {
      case "accepted":
      case "queued":
        return { admission: "queued" as const, commandId };
      case "running":
      case "needs_attention":
      case "completed":
      case "interrupted":
        return { admission: "accepted" as const, commandId };
      case "failed":
        // 只有进入执行前的明确拒绝或重启丢弃排队输入才能自动补发。模型执行失败、查询失败均不能当作未接纳。
        if (isAdmissionRejection(observation.reason))
          return { admission: "rejected" as const, commandId };
        // failed 也可能来自已执行的回合。只有该命令的回合记录才能证明汇报确实送达。
        let beforeRowId: number | undefined;
        let epoch: string | undefined;
        while (true) {
          const page = await ctx.sessions.readRows({ sessionId: report.brainId, limit: 200, beforeRowId });
          if (epoch !== undefined && page.logEpoch !== epoch) break;
          epoch = page.logEpoch;
          if (page.rows.some((row) => row.kind === "turnHeader" && row.sourceCommandId === commandId))
            return { admission: "accepted" as const, commandId };
          const next = page.rows[0]?.rowId;
          if (!page.hasMore || next === undefined || (beforeRowId !== undefined && next >= beforeRowId)) break;
          beforeRowId = next;
        }
    }
  }
  return { admission: "unknown" as const, commandId };
}

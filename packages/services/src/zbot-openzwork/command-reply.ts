import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import { withTrustedZCodeAgentV4Connection } from "#src/zcode-agent/zcodeAgentConnectionScope.js";
import type { ZbotSessionRef } from "./contract.js";

interface ReplySegment {
  text: string;
  messageId?: string;
}

/** 兼容只返回正文的读取端；V4 分段按回合内的显示顺序返回。 */
export type CommandReply = string | readonly ReplySegment[];

export function finalReplyText(reply: CommandReply): string | undefined {
  return typeof reply === "string" ? reply : reply.at(-1)?.text;
}

/** 从同代有效行向前找命令头。工具调用前后的正文都属于该命令，不能把尾段当成全文。 */
export async function readCommandReply(
  agent: Pick<IZCodeAgentService, "conversationRowsRangeV4">,
  target: ZbotSessionRef,
  commandId: string,
  epoch: string,
  signal: AbortSignal,
): Promise<CommandReply | undefined> {
  const replies = new Map<string, ReplySegment[]>();
  let beforeRowId: number | undefined;
  while (!signal.aborted) {
    const page = await agent.conversationRowsRangeV4(
      withTrustedZCodeAgentV4Connection(
        {
          sessionId: target.sessionId,
          workspacePath: target.workspacePath,
          workspaceIdentity: target.workspaceIdentity,
          beforeRowId,
          limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit,
        },
        { connectionId: "zbot:command-preview", clientMode: "desktop-continuous" },
      ),
    );
    if (signal.aborted || page.atLogEpoch !== epoch) return undefined;
    for (let index = page.rows.length - 1; index >= 0; index--) {
      const row = page.rows[index]!;
      if (row.kind === "turnHeader") {
        if (row.sourceCommandId === commandId) {
          const parts = replies.get(row.turnId);
          if (row.state !== "completedSuccess" || !parts) return undefined;
          return parts.reverse();
        }
        replies.delete(row.turnId);
      } else if (row.kind === "assistantText" && row.state === "complete") {
        // 只用 trim 判断空段，裁掉正文缩进会改变原文，也会让超限回复误标为全文。
        if (!row.text.trim()) continue;
        const parts = replies.get(row.turnId);
        // assistantResponseId 来自 transcriptMessageId；普通 entityId 可能只是兼容行标识。
        const segment = {
          text: row.text,
          ...(row.assistantResponseId ? { messageId: row.assistantResponseId } : {}),
        };
        if (parts) parts.push(segment);
        else replies.set(row.turnId, [segment]);
      }
    }
    const next = page.rows[0]?.rowId;
    if (!page.hasMore || next === undefined || (beforeRowId !== undefined && next >= beforeRowId))
      return undefined;
    beforeRowId = next;
  }
  return undefined;
}

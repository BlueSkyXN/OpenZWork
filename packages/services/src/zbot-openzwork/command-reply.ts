import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import { withTrustedZCodeAgentV4Connection } from "#src/zcode-agent/zcodeAgentConnectionScope.js";
import type { ZbotSessionRef } from "./contract.js";
import { PREVIEW_LIMIT } from "./store.js";

/** 从与完成快照同代的有效行向前找命令头；并行结案的命令各自使用本轮最后一段正文。 */
export async function readCommandReply(
  agent: Pick<IZCodeAgentService, "conversationRowsRangeV4">,
  target: ZbotSessionRef,
  commandId: string,
  epoch: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const replies = new Map<string, string>();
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
        if (row.sourceCommandId === commandId)
          return row.state === "completedSuccess" ? replies.get(row.turnId) : undefined;
        replies.delete(row.turnId);
      } else if (
        row.kind === "assistantText" &&
        row.state === "complete" &&
        !replies.has(row.turnId)
      ) {
        const body = row.text.trim();
        if (body) replies.set(row.turnId, body.slice(0, PREVIEW_LIMIT));
      }
    }
    const next = page.rows[0]?.rowId;
    if (!page.hasMore || next === undefined || (beforeRowId !== undefined && next >= beforeRowId))
      return undefined;
    beforeRowId = next;
  }
  return undefined;
}

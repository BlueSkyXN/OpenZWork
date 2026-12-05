import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { Delivery, Operation } from "./contract.js";

// 脱离长会话行的底层字符串，同时保留跨分页边界的 UTF-16 码元。
function excerpt(value: string, offset: number, limit: number) {
  return Buffer.from(value.slice(offset, offset + limit), "utf16le").toString("utf16le");
}

export async function readDelivery(
  sessions: ExtensionContext["sessions"],
  op: Pick<Operation, "sessionId" | "commandId"> & Partial<Pick<Operation, "session">>,
  active: () => boolean,
  offset = 0,
  limit = 3000,
): Promise<Delivery | undefined> {
  // 用完整引用复核原来源。随后只认同一日志代际里带原 commandId 的已完成回合。
  await sessions.readSession(op.session ? { session: op.session, view: "summary" } : { sessionId: op.sessionId, view: "summary" });
  const turns = new Map<string, Delivery>();
  const seenText = new Set<string>();
  let beforeRowId: number | undefined;
  let epoch: string | undefined;
  while (active()) {
    const page = await sessions.readRows({ sessionId: op.sessionId, beforeRowId, limit: 200 });
    if (!active() || (epoch !== undefined && page.logEpoch !== epoch)) return;
    epoch = page.logEpoch;
    for (let i = page.rows.length - 1; i >= 0; i--) {
      const row = page.rows[i]!;
      if (row.kind === "turnHeader") {
        if (row.sourceCommandId === op.commandId)
          return row.state === "completedSuccess"
            ? (turns.get(row.turnId) ?? { text: "", files: [] })
            : undefined;
        turns.delete(row.turnId);
        seenText.delete(row.turnId);
      } else if (
        (row.kind === "assistantText" && row.state === "complete") ||
        row.kind === "artifact"
      ) {
        const delivery = turns.get(row.turnId) ?? { text: "", files: [] };
        if (row.kind === "artifact" && delivery.files.length < 8) {
          delivery.files.unshift({
            name: excerpt(row.displayName, 0, 240),
            version: excerpt(row.artifactVersionId, 0, 240),
          });
        } else if (row.kind === "assistantText" && !seenText.has(row.turnId) && row.text.trim()) {
          seenText.add(row.turnId);
          const value = row.text.trim();
          delivery.text = excerpt(value, offset, limit);
          if (offset + limit < value.length) delivery.nextOffset = offset + limit;
        }
        if (seenText.has(row.turnId) || delivery.files.length) turns.set(row.turnId, delivery);
      }
    }
    const next = page.rows[0]?.rowId;
    if (!page.hasMore || next === undefined || (beforeRowId !== undefined && next >= beforeRowId))
      return;
    beforeRowId = next;
  }
}

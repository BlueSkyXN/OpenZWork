import { SessionControlError } from "@zcode/session-control/contracts";
import type { ZbotRevisionInput, ZbotRevisionResult } from "./contract.js";
import { needsCommandQuery, toAppRef, toRef } from "./session-refs.js";
import type { NewDelegation, ZbotStore } from "./store.js";
import type { ZbotTrackerPorts } from "./tracking.js";

interface RevisionReceipt {
  row: NewDelegation;
  admission: "accepted" | "unknown";
  reason?: string;
}

export function createZbotRevisions(
  ports: Pick<ZbotTrackerPorts, "client" | "now"> & { titleOf(text: string): string },
) {
  // CLI 已返回命令 ID 后 SQLite 仍可能写失败。只保留补登记所需的回执，不保存或重放待执行的输入。
  const unwritten = new Map<string, RevisionReceipt>();
  function record(store: ZbotStore, key: string, receipt: RevisionReceipt): ZbotRevisionResult {
    const retry = unwritten.has(key);
    unwritten.set(key, receipt);
    const { id, inserted } = store.insertDelegation(receipt.row);
    unwritten.delete(key);
    // 同一编号可能回放原命令的接纳结果。只有原来的请求可以使用这个结果清空草稿。
    const reason = receipt.reason ?? (retry || !inserted ? "duplicate" : undefined);
    return { admission: receipt.admission, delegationId: id, ...(reason ? { reason } : {}) };
  }

  return {
    recover(store: ZbotStore) {
      for (const [key, receipt] of unwritten) {
        store.insertDelegationWithoutWaiting(receipt.row);
        unwritten.delete(key);
      }
    },
    async submit(
      store: ZbotStore,
      input: ZbotRevisionInput,
      current: () => void,
    ): Promise<ZbotRevisionResult> {
      const key = JSON.stringify([input.delegationId, input.requestId]);
      const pending = unwritten.get(key);
      if (pending) return record(store, key, pending);
      const original = store.getDelegation(input.delegationId);
      if (!original) throw new SessionControlError("invalid_input", "Delegation not found");
      const reportTo = store.getAssistant(original.assistantId)?.session ?? null;
      const { handle, context } = await ports.client(true);
      current();
      const result = await handle.service.control.sendToSession(context, {
        session: toAppRef(original.target),
        prompt: input.text,
        requestId: input.requestId,
      });
      current();
      // 同号冲突表明这次输入与原命令不一致。已有行由数据库去重保留，
      // 缺少原回执时只按原交付标识这次返工，不能用本次草稿或当前核心代替原命令的来源。
      const conflict = result.reason === "proto.commandConflict";
      const admission = needsCommandQuery(result.reason) ? "unknown" : result.admission;
      if (admission === "rejected")
        return { admission, ...(result.reason ? { reason: result.reason } : {}) };
      return record(store, key, {
        admission,
        ...(conflict ? { reason: result.reason } : {}),
        row: {
          assistantId: original.assistantId,
          reportTo: conflict ? null : reportTo,
          target: toRef(result.operation.session, handle.sourceServerId),
          commandId: result.operation.commandId,
          kind: "send",
          title: conflict ? original.title : ports.titleOf(input.text),
          revisionOf: original.id,
          createdAt: ports.now(),
        },
      });
    },
  };
}

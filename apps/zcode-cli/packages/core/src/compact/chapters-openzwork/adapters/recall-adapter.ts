// OpenZWork(OZ-F019) 压缩后按需从同会话回读，存储与活动分支仍由原运行时管理。
import { getConversationMessageProjectionPolicy } from "@zcode/shared";
import {
  compactBoundaryFromMessage,
  isActiveCompactionBoundaryPart,
} from "../../../agent/compact-session.js";
import { systemReminderAttachmentEntry } from "../../../agent/message-history.js";
import { historyExcerpt, rankPairs, recallTerms, type HistoricalPair } from "../history.js";
import {
  selectActiveConversationBranch,
  type MessageWithParts,
  type MessageId,
} from "../../../runtime/deps.js";
import type { AgentRuntimeInternal } from "../../../runtime/internal.js";
import { priorQuotes } from "../module.js";
import { storedReconstructionInput } from "../origin.js";
import { settingsFor } from "../segments.js";

function visiblePairs(messages: readonly MessageWithParts[]) {
  const pairs = new Map<string, HistoricalPair>();
  for (const message of messages) {
    const { info, parts } = message;
    if (
      info.semantics?.providerVisibility === "hidden" ||
      info.semantics?.uiVisibility === "hidden" ||
      info.semantics?.transcriptVisibility === "hidden"
    )
      continue;
    const policy = getConversationMessageProjectionPolicy(message);
    if (policy !== "realUserInput" && policy !== "visibleAssistant") continue;
    const text = parts
      .flatMap((p) => (p.type === "text" && !p.ignored && !p.synthetic ? [p.text] : []))
      .join("\n")
      .trim();
    if (!text) continue;
    if (info.role === "user" && policy === "realUserInput") {
      const user = storedReconstructionInput(text, info.metadata);
      if (user.trim()) pairs.set(info.id, { userId: info.id, user });
    } else if (
      info.role === "assistant" &&
      policy === "visibleAssistant" &&
      !info.error &&
      !parts.some((p) => p.type === "tool")
    ) {
      const pair = pairs.get(info.parentID);
      if (pair) {
        pair.reply = text;
        pair.replyId = info.id;
      }
    }
  }
  return [...pairs.values()];
}

export async function maybeRecallChapters(
  runtime: AgentRuntimeInternal,
  input: string,
  signal: AbortSignal,
) {
  const store = runtime.sessionStore;
  const query = recallTerms(
    input,
    settingsFor(runtime.config.compact?.reconstructionOptions).recall,
  );
  if (!query || !store || signal.aborted) return;
  const generation = runtime.branchGeneration;
  const stale = () =>
    signal.aborted || runtime.shutdownSignal.aborted || generation !== runtime.branchGeneration;
  const live = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const summary = live.findLast((e) => e.metadata?.compactBoundary);
  const boundary = summary?.metadata?.compactBoundary;
  if (!boundary) return;

  try {
    const session = await store.getSession(runtime.sessionId);
    if (!session || session.time?.deleted || stale()) return;
    const revert = session.revert;
    if (revert && (!revert.keptMessageIDs || !revert.targetMessageID)) return;
    const stored = await store.messages({ sessionID: runtime.sessionId, contentProfile: "index" });
    if (stale()) return;
    const active = selectActiveConversationBranch(
      stored.filter((m) => m.info.sessionID === runtime.sessionId),
      {
        branchCutAfterMessageId: revert?.branchCutAfterMessageID,
        rewindCreatedMessageId: revert?.createdMessageID,
        rewindKeptMessageIds: revert?.keptMessageIDs,
        rewindTargetMessageId: revert?.targetMessageID,
      },
    );
    const at = active.findLastIndex((m) => m.parts.some(isActiveCompactionBoundaryPart));
    if (at < 0) return;
    const saved = compactBoundaryFromMessage(active[at]!);
    if (!saved || saved.boundaryId !== boundary.boundaryId) return;
    const head = saved.preservedSegment?.headMessageId;
    const end = head ? active.findIndex((m) => m.info.id === head) : at;
    if (end <= 0 || end > at) return;
    const bodies = live.flatMap((e) =>
      e.kind === "attachment"
        ? [e.content]
        : typeof e.message.content === "string"
          ? [e.message.content]
          : [],
    );
    // index 只用于定位，不能作为恢复上下文的来源。对完整记录再次检查身份、父子配对和可见性。
    const candidates = rankPairs(query, visiblePairs(active.slice(0, end))).sort(
      (a, b) => a.index - b.index,
    );
    const full: MessageWithParts[] = [];
    for (const { pair } of candidates) {
      for (const id of [pair.userId, pair.replyId]) {
        if (!id) continue;
        const m = await store.messageWithParts({
          sessionID: runtime.sessionId,
          messageID: id as MessageId,
        });
        if (stale()) return;
        if (m?.info.id === id && m.info.sessionID === runtime.sessionId) full.push(m);
      }
    }
    if (
      runtime.messageHistory
        .borrowReadOnlyRuntimeEntries()
        .findLast((e) => e.metadata?.compactBoundary)?.metadata?.compactBoundary?.boundaryId !==
      boundary.boundaryId
    )
      return;
    // 只采信经存储边界核对的合成引文，普通输入即便粘贴相同帧头也不提供替代依据。
    const quotes =
      summary && summary.kind !== "attachment" && typeof summary.message.content === "string"
        ? priorQuotes(summary.message.content)
        : [];
    const body = historyExcerpt(query, visiblePairs(full), bodies, quotes);
    if (!body || stale()) return;
    // 只投影到这一条请求。写成隐藏消息再检查取消，会让已取消的内容在冷恢复后重新出现。
    return systemReminderAttachmentEntry("resume_referenced_session_context", body);
  } catch {
    runtime.logger?.debug("Chapter lookup unavailable", {
      event: "runtime.chapter_recall.skipped",
      module: "core.runtime",
    });
  }
}

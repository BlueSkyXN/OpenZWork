// OpenZWork(OZ-F019) 压缩后按需从同会话回读，存储与活动分支仍由原运行时管理。
import { getConversationMessageProjectionPolicy } from "@zcode/shared";
import {
  compactActiveSessionMessages,
  compactBoundaryFromMessage,
  isActiveCompactionBoundaryPart,
} from "../../../agent/compact-session.js";
import { systemReminderAttachmentEntry } from "../../../agent/message-history.js";
import { historyExcerpt, recallPlan, recallTerms, type HistoricalPair } from "../history.js";
import {
  selectActiveConversationBranch,
  type MessageWithParts,
  type MessageId,
} from "../../../runtime/deps.js";
import type { AgentRuntimeInternal } from "../../../runtime/internal.js";
import { priorQuotes, userText } from "../module.js";
import { storedReconstructionParts } from "../origin.js";
import { settingsFor } from "../segments.js";

function visiblePairs(
  messages: readonly MessageWithParts[],
  windowInputs?: ReadonlyMap<string, string>,
) {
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
      .join("\n");
    if (!text.trim()) continue;
    if (info.role === "user" && policy === "realUserInput") {
      const sections = storedReconstructionParts(text, info.metadata);
      const stored = sections.filter(Boolean).join("\n");
      const own = windowInputs ? windowInputs.get(stored.trim()) : stored;
      if (!own) continue;
      // 先核实完整投影，再按结构区分正文和每条本人批注。尾注偏移只属于正文。
      const inputs = own === stored ? sections : [own];
      const end = info.metadata?.epilogueStart;
      if (typeof end === "number" && Number.isInteger(end) && end >= 0)
        inputs[0] = inputs[0]!.slice(0, end);
      const userParts = inputs.filter(Boolean);
      const user = userParts.join("\n").trim();
      if (user)
        pairs.set(info.id, {
          userId: info.id,
          user,
          userParts: userParts.length > 1 ? userParts : undefined,
        });
    } else if (
      info.role === "assistant" &&
      policy === "visibleAssistant" &&
      !info.error &&
      !parts.some((p) => p.type === "tool")
    ) {
      const pair = pairs.get(info.parentID);
      if (pair) {
        pair.reply = text.trim();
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
  const live = [...runtime.messageHistory.borrowReadOnlyRuntimeEntries()];
  const boundaryIndex = live.findLastIndex((e) => e.metadata?.compactBoundary);
  const summary = live[boundaryIndex];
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
    // 只采信经存储边界核对的合成引文，普通输入即便粘贴相同帧头也不提供替代依据。
    const quotes =
      summary && summary.kind !== "attachment" && typeof summary.message.content === "string"
        ? priorQuotes(summary.message.content)
        : [];
    const { ids, eligible } = recallPlan(query, visiblePairs(active.slice(0, end)), quotes);
    if (!ids.size) return;
    const full: MessageWithParts[] = [];
    for (const id of ids) {
      if (stale()) return;
      const m = await store.messageWithParts({
        sessionID: runtime.sessionId,
        messageID: id as MessageId,
      });
      if (stale()) return;
      if (m?.info.id === id && m.info.sessionID === runtime.sessionId) full.push(m);
    }
    const now = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
    if (now.length !== live.length || live.some((entry, i) => entry !== now[i])) return;
    // 压缩后的更正不一定命中旧回单。原文只取当前窗口，按活动分支中可见消息的顺序核对，
    // 避免隐藏副本改变最近一次更正。保留段和新输入都只用于核对，不作为历史命中。
    const windowInputs = new Map<string, string>();
    for (const entry of live.slice(boundaryIndex + 1)) {
      const text = userText(entry);
      if (text?.trim()) windowInputs.set(text.trim(), text);
    }
    const current = visiblePairs(
      compactActiveSessionMessages(active, at, true).filter((m) => m.info.role === "user"),
      windowInputs,
    ).flatMap(({ user, userParts }) => userParts ?? [user]);
    const body = historyExcerpt(query, visiblePairs(full), bodies, quotes, eligible, {
      current,
      input,
    });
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

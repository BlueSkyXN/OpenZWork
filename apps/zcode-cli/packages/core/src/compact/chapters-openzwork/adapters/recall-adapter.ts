// OpenZWork(OZ-F019) 压缩后按需从同会话回读，存储与活动分支仍由原运行时管理。
import { compactActiveSessionMessages } from "../../../agent/compact-session.js";
import { systemReminderAttachmentEntry } from "../../../agent/message-history.js";
import { historyExcerpt, recallPlan, recallTerms } from "../history.js";
import type { AgentRuntimeInternal } from "../../../runtime/internal.js";
import { priorQuotes, userText } from "../module.js";
import { settingsFor } from "../segments.js";
import { historyWindow, readOriginals, visiblePairs } from "./history-source.js";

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
    const window = await historyWindow(runtime, boundary.boundaryId, stale);
    if (!window) return;
    const { active, at, end } = window;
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
    const full = await readOriginals(runtime, ids, stale);
    if (!full) return;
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

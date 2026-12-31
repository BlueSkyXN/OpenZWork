// 仅在普通输入满足历史回读条件后查询当前活动分支。索引只用于定位。
import { getConversationMessageProjectionPolicy } from "@zcode/shared";
import {
  compactBoundaryFromMessage,
  isActiveCompactionBoundaryPart,
} from "../../../agent/compact-session.js";
import {
  selectActiveConversationBranch,
  type MessageWithParts,
  type MessageId,
} from "../../../runtime/deps.js";
import type { AgentRuntimeInternal } from "../../../runtime/internal.js";
import type { HistoricalPair } from "../history.js";
import { storedReconstructionParts } from "../origin.js";

export function visiblePairs(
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

export async function historyWindow(
  runtime: AgentRuntimeInternal,
  boundaryId: string,
  stale: () => boolean,
) {
  const store = runtime.sessionStore;
  if (!store || stale()) return;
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
  if (!saved || saved.boundaryId !== boundaryId) return;
  const head = saved.preservedSegment?.headMessageId;
  const end = head ? active.findIndex((m) => m.info.id === head) : at;
  if (end <= 0 || end > at) return;
  return { active, at, end };
}

export async function readOriginals(
  runtime: AgentRuntimeInternal,
  ids: Iterable<string>,
  stale: () => boolean,
) {
  const store = runtime.sessionStore;
  if (!store) return;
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
  return full;
}

import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { MessagePart } from "@zcode/contracts";
import { ZBOT_PLUGIN_ID } from "@zcode/shared";
import { requestBody, requestProjection } from "./segments.js";
import type { Chapter } from "./contract.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

// 即时输入和落库 intent 的投递字段位置不同。代发输入返回空列表，不退回模型可见正文。
function ownInputParts(text: string, intent: unknown): string[] {
  const data = record(intent);
  if (data?.source !== undefined) {
    const source = record(data.source);
    // 准入时可能回退到队列，重放也可能立即消费排队输入。只有原请求能区分首发与回流。
    const delivery = data.requestedDelivery ?? record(data.delivery)?.requested;
    if (
      source?.kind !== "extension" ||
      source.pluginId !== ZBOT_PLUGIN_ID ||
      source.textOnly === true ||
      delivery !== "startNow"
    )
      return [];
  }
  const comments = Array.isArray(data?.conversationQuotes)
    ? data.conversationQuotes.flatMap((q) => {
        const value = record(q)?.comment;
        return typeof value === "string" && value.trim() ? [value] : [];
      })
    : [];
  return [text, ...comments];
}

export function ownReconstructionInput(text: string, intent: unknown): string {
  return ownInputParts(text, intent).filter(Boolean).join("\n");
}

// 只随本次选材的章节对象保留分段，不写入引文或会话。两条同文消息的批注边界可能不同。
// 完整的多行旧引文只有合并文本，已经没有可核对的正文与批注分界。
export type ChapterSections = readonly string[] | "merged";
export const chapterSections = new WeakMap<Chapter, ChapterSections>();

export function projectedSections(entry: RuntimeMessageEntry, user: string, rendered?: string) {
  const body = entry.metadata?.memoryInputText;
  if (body === undefined || user === body || entry.metadata?.reconstructionInput !== user) return;
  // 只有已知的本人正文和完整选材文本都能逐字核实时，才用投影中的结构化批注恢复分界。
  // 不搜索正文中的引文标记，不从引用原文补充任何内容。
  const prefix = (body ? body + "\n\n" : "") + "<conversation_quote>\n";
  const projected = requestProjection(rendered ?? "");
  if (!projected.startsWith(prefix)) return;
  const end = projected.indexOf("\n</conversation_quote>", prefix.length);
  if (end < 0) return;
  try {
    const conversationQuotes: unknown = JSON.parse(projected.slice(prefix.length, end));
    const parts = ownInputParts(body, { conversationQuotes }).filter(Boolean);
    if (parts.length > 1 && parts.join("\n") === user) return parts;
  } catch {
    // 旧记录或不完整的投影仍按原来的本人正文处理。
    return;
  }
}

export function storedReconstructionParts(text: string, metadata: unknown) {
  const meta = record(metadata);
  const intent = meta?.conversationInputIntent ?? meta?.inputIntent;
  return ownInputParts(requestBody(text), intent);
}

// 旧记录保留投影兼容性；带有 intent 的记录只能从真实文本 part 和批注恢复本人输入。
export function restoreReconstructionInput(
  entry: RuntimeMessageEntry | undefined,
  parts: readonly MessagePart[],
  intent: unknown,
) {
  if (!intent || entry?.metadata?.source !== "real_user") return;
  const body = parts
    .flatMap((part) =>
      part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : [],
    )
    .join("\n");
  entry.metadata.reconstructionInput = ownReconstructionInput(requestBody(body), intent);
}

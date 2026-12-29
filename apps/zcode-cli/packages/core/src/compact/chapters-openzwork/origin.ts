import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { MessagePart } from "@zcode/contracts";
import { ZBOT_PLUGIN_ID } from "@zcode/shared";
import { requestBody } from "./segments.js";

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

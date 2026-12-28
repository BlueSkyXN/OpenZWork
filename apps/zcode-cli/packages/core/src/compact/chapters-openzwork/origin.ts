import { ZBOT_PLUGIN_ID } from "@zcode/shared";
import { requestBody } from "./segments.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

// 即时输入和落库 intent 的投递字段位置不同。明确的空串禁止退回模型可见正文。
export function ownReconstructionInput(text: string, intent: unknown): string {
  const data = record(intent);
  if (data?.source !== undefined) {
    const source = record(data.source);
    const delivery = data.admittedDelivery ?? record(data.delivery)?.admitted;
    if (
      source?.kind !== "extension" ||
      source.pluginId !== ZBOT_PLUGIN_ID ||
      source.textOnly === true ||
      delivery !== "startNow"
    )
      return "";
  }
  const comments = Array.isArray(data?.conversationQuotes)
    ? data.conversationQuotes.flatMap((q) => {
        const value = record(q)?.comment;
        return typeof value === "string" && value.trim() ? [value] : [];
      })
    : [];
  return [text, ...comments].filter(Boolean).join("\n");
}

export function storedReconstructionInput(text: string, metadata: unknown) {
  const meta = record(metadata);
  const intent = meta?.conversationInputIntent ?? meta?.inputIntent;
  return ownReconstructionInput(requestBody(text), intent);
}

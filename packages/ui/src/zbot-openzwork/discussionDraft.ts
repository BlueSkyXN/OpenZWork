import { resolveWorkspaceKey } from "@zcode/shared";
import type { ZbotDiscussionSource, ZbotDiscussionTarget } from "./contract.js";

export type DiscussionIntent = {
  targets: ZbotDiscussionTarget[];
  quote?: { id: string; index: number };
};

export const discussionKey = (t: ZbotDiscussionTarget) =>
  t.kind === "core"
    ? t.kind
    : JSON.stringify([
        t.kind,
        t.session?.sourceServerId,
        t.session && resolveWorkspaceKey(t.session),
        t.session?.sessionId,
      ]);

export function encodeIntent(source: ZbotDiscussionSource, intent: DiscussionIntent) {
  if (!intent.targets.length && !intent.quote) return undefined;
  return JSON.stringify({
    ...intent,
    workspace: resolveWorkspaceKey(source),
    sessionId: source.sessionId,
  });
}

// 损坏的收件人不能被过滤成空数组，否则原本的请教会变成普通执行。
export function readIntent(source: ZbotDiscussionSource, raw?: string): DiscussionIntent | null {
  if (raw === undefined) return { targets: [] };
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const data = value as DiscussionIntent & { workspace: string; sessionId: string };
    if (
      data.workspace !== resolveWorkspaceKey(source) ||
      data.sessionId !== source.sessionId ||
      !Array.isArray(data.targets) ||
      data.targets.length > 8
    )
      return null;
    if (!data.targets.length && !data.quote) return null;
    if (
      data.quote &&
      (typeof data.quote.id !== "string" ||
        !Number.isInteger(data.quote.index) ||
        data.quote.index < 0)
    )
      return null;
    for (const t of data.targets) {
      if (
        !t ||
        !["session", "companion", "core"].includes(t.kind) ||
        typeof t.name !== "string" ||
        !t.name.trim()
      )
        return null;
      if (t.kind === "core" && t.session === undefined) continue;
      const r = t.session;
      if (
        !r ||
        ![r.sourceServerId, r.workspacePath, r.sessionId].every(
          (v) => typeof v === "string" && v.trim(),
        ) ||
        (r.workspaceIdentity !== undefined && typeof r.workspaceIdentity !== "string")
      )
        return null;
    }
    return new Set(data.targets.map(discussionKey)).size === data.targets.length ? data : null;
  } catch {
    return null;
  }
}

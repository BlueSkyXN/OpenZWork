import { copyFile, constants, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@zcode-dev/plugin-api";
import type { SendIntent } from "./contract.js";
import { record } from "./operations.js";

export async function assistantPresence(
  sessions: ExtensionContext["sessions"],
  brain: string,
  active: () => boolean,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await sessions.listSessions({
      archived: "include",
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    if (!active()) return "unavailable";
    if (
      page.sessions.some(
        ({ session }) =>
          session.sessionId === brain && (session.sourceServerId ?? "local") === "local",
      )
    )
      return "present";
    // 空列表也可能来自离线来源，只有完整查过本机 Host 才能确认助理已删除。
    if (
      !page.searchScope?.scopes.some((s) => s.scope === "host" && s.sourceServerId === "local") ||
      page.searchScope.unavailableSources.some((s) => s.sourceServerId === "local")
    )
      return "unavailable";
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) throw new Error("本机会话目录分页未前进，请重新核对。");
      seen.add(cursor);
    }
  } while (cursor);
  // 分页之间目录可能变化；原会话仍能读取时保留绑定。
  try {
    await sessions.readSession({ sessionId: brain, view: "summary" });
    return "present";
  } catch (error) {
    if (record(error) && error.code === "forbidden") return "missing";
    if (record(error) && (error.code === "not-granted" || error.code === "not-declared"))
      throw error;
    return "unavailable";
  }
}

export async function submitAssistantInput(ctx: ExtensionContext, intent: SendIntent) {
  const common = {
    prompt: intent.text,
    requestId: intent.requestId,
    ...(intent.model ? { model: intent.model } : {}),
  };
  if (intent.brainId) {
    const result = await ctx.sessions.sendToSession({
      ...common,
      sessionId: intent.brainId,
    });
    if (result.admission === "unknown")
      throw new Error("Submission status is unknown. Retry to reconcile.");
    return {
      accepted: result.admission === "accepted",
      brainId: intent.brainId,
      reason: result.reason,
    };
  }
  const workspace = join(ctx.extension.dataPath, "workspace");
  await mkdir(workspace, { recursive: true });
  try {
    await copyFile(
      join(ctx.extension.path, "templates", "AGENTS.md"),
      join(workspace, "AGENTS.md"),
      constants.COPYFILE_EXCL,
    );
  } catch (error) {
    if (!record(error) || error.code !== "EEXIST") throw error;
  }
  const result = await ctx.sessions.createSession({ ...common, mode: "build" });
  if (result.creation === "unknown" || result.firstInput === "unknown")
    throw new Error("Submission status is unknown. Retry to reconcile.");
  return {
    accepted: result.creation === "created" && result.firstInput === "accepted",
    brainId: result.session?.sessionId ?? null,
    reason: result.reason,
  };
}

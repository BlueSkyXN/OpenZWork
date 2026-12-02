import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newState, type AssistantState } from "./contract.js";
import { record, sessionId, readOperation, operationKey } from "./operations.js";

export function missing(error: unknown): boolean {
  return record(error) && error.code === "ENOENT";
}
export async function loadState(root: string): Promise<AssistantState> {
  let raw: string;
  try {
    raw = await readFile(join(root, "state.json"), "utf8");
  } catch (error) {
    if (missing(error)) return newState();
    throw error;
  }
  let data: unknown = JSON.parse(raw);
  if (record(data) && data.version === 2) {
    const revision = data.indexRevision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
      throw new Error("Invalid Zbot index revision");
    const index: unknown = JSON.parse(await readFile(join(root, indexFile(revision)), "utf8"));
    if (!record(index) || index.revision !== revision)
      throw new Error("Zbot assignment index does not match its checkpoint");
    data = { ...data, version: 1, items: index.items, autoCommands: index.autoCommands };
  }
  if (
    !record(data) ||
    data.version !== 1 ||
    (data.brainId !== null && !sessionId(data.brainId)) ||
    !Array.isArray(data.items) ||
    !Array.isArray(data.events) ||
    !Array.isArray(data.autoCommands)
  )
    throw new Error("Zbot state file is invalid");
  for (const item of data.items) {
    if (
      !record(item) ||
      typeof item.key !== "string" ||
      typeof item.title !== "string" ||
      typeof item.callId !== "string" ||
      !Number.isSafeInteger(item.sequence) ||
      ![
        "accepted",
        "queued",
        "running",
        "needs_attention",
        "completed",
        "failed",
        "interrupted",
        "unknown",
        "rejected",
      ].includes(String(item.status))
    )
      throw new Error("Invalid Zbot task record");
    if (item.delivery !== undefined) {
      const d = item.delivery;
      // 交付预览可从原任务重取。损坏的预览不影响已有委托与输入回执。
      if (
        !record(d) ||
        typeof d.text !== "string" ||
        d.text.length > 3000 ||
        (d.nextOffset !== undefined && d.nextOffset !== d.text.length) ||
        !Array.isArray(d.files) ||
        d.files.length > 8 ||
        d.files.some(
          (f) =>
            !record(f) ||
            typeof f.name !== "string" ||
            typeof f.version !== "string" ||
            f.name.length > 240 ||
            f.version.length > 240,
        )
      )
        delete item.delivery;
    }
    if (item.operation) {
      const op = readOperation(item.operation);
      if (!op || operationKey(op) !== item.key) throw new Error("Invalid Zbot operation");
    }
  }
  if (
    data.pending !== null &&
    (!record(data.pending) ||
      typeof data.pending.requestId !== "string" ||
      typeof data.pending.text !== "string" ||
      typeof data.pending.model !== "string" ||
      (data.pending.revisionOf !== undefined &&
        (typeof data.pending.revisionOf !== "string" ||
          typeof data.pending.revisionPrompt !== "string")) ||
      (data.pending.brainId !== null && !sessionId(data.pending.brainId)))
  )
    throw new Error("Invalid pending Zbot input");
  if (data.autoCommands.some((id) => typeof id !== "string"))
    throw new Error("Invalid Zbot command history");
  if (
    data.reporting !== null &&
    (!record(data.reporting) ||
      typeof data.reporting.requestId !== "string" ||
      !sessionId(data.reporting.brainId) ||
      !Array.isArray(data.reporting.events))
  )
    throw new Error("Invalid Zbot progress report");
  for (const event of [
    ...data.events,
    ...(record(data.reporting) && Array.isArray(data.reporting.events)
      ? data.reporting.events
      : []),
  ]) {
    if (
      !record(event) ||
      !sessionId(event.sessionId) ||
      typeof event.commandId !== "string" ||
      typeof event.key !== "string" ||
      !Number.isSafeInteger(event.sequence) ||
      !["needs_attention", "failed", "interrupted", "completed"].includes(String(event.status))
    )
      throw new Error("Invalid Zbot progress event");
  }
  if (
    data.history !== undefined &&
    (!record(data.history) ||
      data.history.brainId !== data.brainId ||
      typeof data.history.logEpoch !== "string" ||
      !Number.isSafeInteger(data.history.revision))
  )
    delete data.history;
  return data as unknown as AssistantState;
}
function indexFile(revision: number): string {
  return "work-index-" + (revision % 2) + ".json";
}
export async function saveState(
  root: string,
  state: AssistantState,
  indexChanged = true,
): Promise<void> {
  const { items, autoCommands, ...control } = state;
  const rewrite = indexChanged || state.indexRevision === undefined;
  const revision = rewrite ? (state.indexRevision ?? 0) + 1 : state.indexRevision!;
  // 先固定同一时刻的两份数据。写入备用槽，再原子切换指针，中途退出时旧槽仍完整。
  const metadata = JSON.stringify({ ...control, version: 2, indexRevision: revision });
  if (rewrite)
    await writePrivateText(
      root,
      indexFile(revision),
      JSON.stringify({ revision, items, autoCommands }),
    );
  await writePrivateText(root, "state.json", metadata);
  state.indexRevision = revision;
}
export async function savePrivateJson(
  root: string,
  name: "state.json" | "profile.json",
  value: unknown,
): Promise<void> {
  return writePrivateText(root, name, JSON.stringify(value));
}
async function writePrivateText(root: string, name: string, text: string) {
  const target = join(root, name);
  const tmp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

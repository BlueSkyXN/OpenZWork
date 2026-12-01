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
  const data: unknown = JSON.parse(raw);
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
  return data as unknown as AssistantState;
}
export async function saveState(root: string, state: AssistantState): Promise<void> {
  return savePrivateJson(root, "state.json", state);
}
export async function savePrivateJson(
  root: string,
  name: "state.json" | "profile.json",
  value: unknown,
): Promise<void> {
  const target = join(root, name);
  const tmp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

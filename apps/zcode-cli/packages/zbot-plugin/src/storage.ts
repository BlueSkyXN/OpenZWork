import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newState, type AssistantState } from "./contract.js";
import { record, sessionId, readOperation, operationKey } from "./operations.js";

// 升级时修改的旧索引也要随下一次只写控制状态的检查点切换到备用槽。
const migratedIndexes = new WeakSet<AssistantState>();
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
  const legacy = record(data) && (data.version === 1 || data.version === 2);
  if (record(data) && (data.version === 2 || data.version === 3)) {
    const revision = data.indexRevision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
      throw new Error("Invalid Zbot index revision");
    const index: unknown = JSON.parse(await readFile(join(root, indexFile(revision)), "utf8"));
    if (!record(index) || index.revision !== revision)
      throw new Error("Zbot assignment index does not match its checkpoint");
    if (Array.isArray(index.companionRunIds)) {
      data.companionRunIds = index.companionRunIds.filter((id): id is string => typeof id === "string");
    } else if (Array.isArray(data.companionRunIds)) {
      delete data.companionHistoryFloor;
    }
    data = { ...data, items: index.items, autoCommands: index.autoCommands };
  }
  if (record(data)) {
    // 旧索引遗漏了接纳未知回执里的操作身份，重新读一次原会话来合并已重试的记录。
    if (
      data.version !== 3 &&
      Array.isArray(data.items) &&
      data.items.some((item) => record(item) && item.status === "unknown" && !item.operation)
    )
      delete data.history;
    if (data.version === 1 || data.version === 2) {
      data.pendingInputs = data.pending === null ? [] : [data.pending];
      delete data.pending;
      data.reports = data.reporting === null ? [] : [data.reporting];
      delete data.reporting;
    }
    if (data.version === 2 || data.version === 3) data.version = 1;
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
    !Array.isArray(data.pendingInputs) ||
    data.pendingInputs.some(
      (input) =>
        !record(input) ||
        typeof input.requestId !== "string" ||
        typeof input.text !== "string" ||
        typeof input.model !== "string" ||
        (input.revisionOf !== undefined &&
          (typeof input.revisionOf !== "string" || typeof input.revisionPrompt !== "string")) ||
        (input.brainId !== null && !sessionId(input.brainId)),
    )
  )
    throw new Error("Invalid pending Zbot input");
  if (data.autoCommands.some((id) => typeof id !== "string"))
    throw new Error("Invalid Zbot command history");
  if (!Array.isArray(data.reports)) throw new Error("Invalid Zbot progress reports");
  const reportEvents: unknown[] = [...data.events];
  for (const report of data.reports) {
    if (
      !record(report) ||
      typeof report.requestId !== "string" ||
      !sessionId(report.brainId) ||
      !Array.isArray(report.events) ||
      report.brainId !== data.brainId ||
      (report.attempt !== undefined &&
        report.attempt !== "not-sent" &&
        report.attempt !== "unconfirmed")
    )
      throw new Error("Invalid Zbot progress report");
    reportEvents.push(...report.events);
  }
  for (const event of reportEvents) {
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
  if (data.retiredBrainIds !== undefined && (!Array.isArray(data.retiredBrainIds) || !data.retiredBrainIds.every(sessionId)))
    throw new Error("Invalid Zbot retired session record");
  if (data.companionRunIds !== undefined && (!Array.isArray(data.companionRunIds) || !data.companionRunIds.every(id=>typeof id==="string")))
    throw new Error("Invalid Zbot run receipt index");
  if (
    data.companionHistoryFloor !== undefined &&
    data.companionHistoryFloor !== null &&
    (!record(data.companionHistoryFloor) ||
      typeof data.companionHistoryFloor.at !== "number" ||
      !Number.isFinite(data.companionHistoryFloor.at) ||
      typeof data.companionHistoryFloor.id !== "string")
  )
    delete data.companionHistoryFloor;
  const state = data as unknown as AssistantState;
  if (legacy) {
    migratedIndexes.add(state);
    // 旧版只缓存最近百项交付。补查这些项里的缺失结果；更早的缓存按原有策略按需读取。
    const recent = [...state.items]
      .sort((a, b) => (b.rowId ?? b.afterRowId ?? 0) - (a.rowId ?? a.afterRowId ?? 0))
      .slice(0, 100);
    for (const item of recent) {
      if (item.status === "completed" && item.operation && !item.delivery)
        item.deliveryPending = true;
    }
  }
  return state;
}
function indexFile(revision: number): string {
  return "work-index-" + (revision % 2) + ".json";
}
export async function saveState(
  root: string,
  state: AssistantState,
  indexChanged = true,
): Promise<void> {
  const { items, autoCommands, companionRunIds, ...control } = state;
  const rewrite = indexChanged || migratedIndexes.has(state) || state.indexRevision === undefined;
  const revision = rewrite ? (state.indexRevision ?? 0) + 1 : state.indexRevision!;
  // 先固定同一时刻的两份数据。写入备用槽，再原子切换指针，中途退出时旧槽仍完整。
  const boundedRunIds = companionRunIds?.slice(-200);
  const metadata = JSON.stringify({ ...control, companionRunIds: boundedRunIds?.slice(-100), version: 3, indexRevision: revision });
  if (rewrite)
    await writePrivateText(
      root,
      indexFile(revision),
      JSON.stringify({ revision, items, autoCommands, companionRunIds: boundedRunIds }),
    );
  await writePrivateText(root, "state.json", metadata);
  state.indexRevision = revision;
  migratedIndexes.delete(state);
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

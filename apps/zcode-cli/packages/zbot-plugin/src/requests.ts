import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record, sessionId } from "./operations.js";
import { missing } from "./storage.js";

export interface InputReceipt {
  requestId: string;
  digest: string;
  brainId: string | null;
  accepted: boolean;
  reason?: string;
  revisionOf?: string;
}
interface ClientInput {
  revisionOf?: string;
  requestId: string;
  text: string;
}
export function requestIdentity(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    throw new Error("请求 ID 必须是 UUID。");
  return id.toLowerCase();
}
export const inputDigest = (text: string) => createHash("sha256").update(text).digest("hex");
export async function readReceipt(root: string, id: string): Promise<InputReceipt | undefined> {
  try {
    const r: unknown = JSON.parse(
      await readFile(join(root, "receipts", inputDigest(id) + ".json"), "utf8"),
    );
    if (
      !record(r) ||
      r.requestId !== id ||
      typeof r.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(r.digest) ||
      typeof r.accepted !== "boolean" ||
      (r.brainId !== null && !sessionId(r.brainId)) ||
      (r.revisionOf !== undefined && typeof r.revisionOf !== "string") ||
      (r.reason !== undefined && typeof r.reason !== "string")
    )
      throw new Error("Zbot 提交回执损坏。");
    return r as unknown as InputReceipt;
  } catch (e) {
    if (missing(e)) return;
    throw e;
  }
}
// 先完整写临时文件，再独占发布。并发进程不会读到半份正文，也不能覆盖已发布的意图。
async function createOnce(dir: string, id: string, value: unknown): Promise<boolean> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, id + ".json"),
    tmp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await link(tmp, target);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    await rm(tmp, { force: true });
  }
}
export async function storeReceipt(root: string, value: InputReceipt): Promise<void> {
  if (await createOnce(join(root, "receipts"), inputDigest(value.requestId), value)) return;
  const prior = await readReceipt(root, value.requestId);
  if (
    prior?.digest !== value.digest ||
    prior.brainId !== value.brainId ||
    prior.accepted !== value.accepted ||
    prior.revisionOf !== value.revisionOf
  )
    throw new Error("请求 ID 已有不同回执。");
}
async function readClientInput(dir: string, id: string): Promise<ClientInput | undefined> {
  try {
    const r: unknown = JSON.parse(await readFile(join(dir, requestIdentity(id) + ".json"), "utf8"));
    if (!record(r) || r.requestId !== id || typeof r.text !== "string")
      throw new Error("CLI 待核对输入损坏。");
    if (r.revisionOf !== undefined && typeof r.revisionOf !== "string")
      throw new Error("CLI 待核对输入损坏。");
    return {
      requestId: id,
      text: r.text,
      ...(typeof r.revisionOf === "string" ? { revisionOf: r.revisionOf } : {}),
    };
  } catch (e) {
    if (missing(e)) return;
    throw e;
  }
}
export async function prepareClientInput(
  root: string,
  text: string | undefined,
  id?: string,
  revisionOf?: string,
): Promise<ClientInput | undefined> {
  const dir = join(root, "cli-pending");
  const prompt = text?.trim();
  if (prompt !== undefined && (!prompt || prompt.length > 16000))
    throw new Error("消息长度应在 1 到 16000 个字符之间。");
  if (id) id = requestIdentity(id);
  if (!id) {
    const names = await readdir(dir).catch((e: unknown) => {
      if (missing(e)) return [];
      throw e;
    });
    const candidates: ClientInput[] = [];
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const entry = await readClientInput(dir, name.slice(0, -5));
      if (
        entry &&
        (prompt === undefined || (prompt === entry.text && entry.revisionOf === revisionOf))
      )
        candidates.push(entry);
    }
    if (candidates.length > 1)
      throw new Error(
        "有多条待核对输入，请用 --request-id 指定：" +
          candidates.map((c) => c.requestId).join(", "),
      );
    if (candidates.length === 1) return candidates[0];
  }
  if (!prompt) return id ? await readClientInput(dir, id) : undefined;
  const input = {
    requestId: id ?? randomUUID(),
    text: prompt,
    ...(revisionOf !== undefined ? { revisionOf } : {}),
  };
  if (!(await createOnce(dir, input.requestId, input))) {
    // 另一个 CLI 可能刚收到同一 ID 的回执并移除了临时文件。此时仍可向助理核对。
    const competing = await readClientInput(dir, input.requestId);
    if (competing && (competing.text !== prompt || competing.revisionOf !== revisionOf))
      throw new Error("这个请求 ID 已用于其他正文。");
  }
  return input;
}
export const clearClientInput = (root: string, id: string) =>
  rm(join(root, "cli-pending", requestIdentity(id) + ".json"), { force: true });

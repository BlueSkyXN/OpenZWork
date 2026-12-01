import { randomUUID } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record, sessionId } from "./operations.js";
import { missing } from "./storage.js";

interface PairRequest {
  version: 1;
  brainId: string;
  identity: string;
  nonce: string;
  label: string;
  createdAt: number;
}
export async function readMirrorRequest(
  root: string,
  brain: string | null,
): Promise<PairRequest | null> {
  if (!sessionId(brain)) return null;
  let input: unknown;
  try {
    input = JSON.parse(await readFile(join(root, "feishu-request.json"), "utf8"));
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (
    !record(input) ||
    input.version !== 1 ||
    input.brainId !== brain ||
    typeof input.nonce !== "string" ||
    typeof input.label !== "string" ||
    typeof input.identity !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.identity) ||
    typeof input.createdAt !== "number" ||
    Math.abs(Date.now() - input.createdAt) > 10 * 60_000
  )
    return null;
  try {
    await readFile(join(root, "feishu-owner-" + brain + ".json"), "utf8");
    return null;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  return input as unknown as PairRequest;
}
export async function acceptMirror(root: string, brain: string, nonce: string): Promise<void> {
  const request = await readMirrorRequest(root, brain);
  if (!request || request.nonce !== nonce) throw new Error("Pairing request expired");
  const name = join(root, "feishu-owner-" + brain + ".json");
  // 此会话的收件身份只写一次。另一管理者即使重新选择同一任务，也不能接收之前的委托。
  const owner = JSON.stringify({
    version: 1,
    brainId: brain,
    identity: request.identity,
  });
  const temporary = name + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, owner, { flag: "wx", mode: 0o600 });
    await link(temporary, name);
  } catch (error) {
    if (!record(error) || error.code !== "EEXIST") throw error;
    if ((await readFile(name, "utf8")) !== owner)
      throw new Error("This assistant already has a paired recipient");
  } finally {
    await rm(temporary, { force: true });
  }
}

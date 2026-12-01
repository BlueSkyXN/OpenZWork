import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { record } from "./operations.js";
import { missing, savePrivateJson } from "./storage.js";

export interface AssistantProfile {
  revision: string;
  name: string;
  role: string;
  memory: string;
}
const EMPTY: AssistantProfile = { revision: "", name: "", role: "", memory: "" };
const MAX_FILE_BYTES = 96 * 1024;
function fields(value: unknown): Pick<AssistantProfile, "name" | "role" | "memory"> {
  if (!record(value)) throw new Error("助理资料格式无效");
  const read = (key: string, limit: number) => {
    const text = value[key];
    if (typeof text !== "string" || text.length > limit)
      throw new Error("助理资料超出长度或格式不正确：" + key);
    return text.trim();
  };
  return { name: read("name", 80), role: read("role", 4000), memory: read("memory", 12000) };
}
export async function readProfile(root: string): Promise<AssistantProfile> {
  let handle;
  try {
    handle = await open(join(root, "profile.json"), "r");
    const size = (await handle.stat()).size;
    if (size > MAX_FILE_BYTES) throw new Error("助理资料文件过大");
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const chunk = await handle.read(buffer, offset, size - offset, offset);
      if (!chunk.bytesRead) break;
      offset += chunk.bytesRead;
    }
    const raw: unknown = JSON.parse(buffer.toString("utf8", 0, offset));
    if (!record(raw) || raw.version !== 1 || typeof raw.revision !== "string" || !raw.revision)
      throw new Error("助理资料版本无效");
    return { revision: raw.revision, ...fields(raw) };
  } catch (error) {
    if (missing(error)) return { ...EMPTY };
    throw error;
  } finally {
    await handle?.close();
  }
}
/** 当前运行时串行调用，并用修订号保护其他入口尚未保存的编辑。 */
export async function saveProfile(
  root: string,
  revision: string,
  value: unknown,
): Promise<AssistantProfile> {
  const draft = fields(value);
  const current = await readProfile(root);
  if (current.revision !== revision) throw new Error("助理设定已更新，请重新加载后再保存。");
  if (current.name === draft.name && current.role === draft.role && current.memory === draft.memory)
    return current;
  const next = { revision: randomUUID(), ...draft };
  await savePrivateJson(root, "profile.json", { version: 1, ...next });
  return next;
}
export function profileContext(profile: AssistantProfile): string {
  if (!profile.name && !profile.role && !profile.memory) return "";
  return [
    "下列资料来自用户保存的 Zbot 设定。补充记忆用于理解偏好和已知事实；派工与审批依据本轮用户请求和项目授权。",
    JSON.stringify({ name: profile.name, role: profile.role, memory: profile.memory }),
  ].join("\n");
}

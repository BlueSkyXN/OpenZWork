import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { BotActor, BotConfig } from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";

import type { ZbotDataDirectory, ZbotMirrorScope, ZbotMirrorVerdict } from "./contract.js";
export type { ZbotDataDirectory } from "./contract.js";

const PLUGIN_ID = "zbot@zcode-plugins-official";

export function isZbotWorkspace(path: string) {
  const parts = path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase().split("/");
  return parts.slice(-3).join("/") === "data/" + PLUGIN_ID + "/workspace";
}
async function readRecord(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/** OpenZWork(OZ-F015)：原任务广播面向所有绑定者，私有助理必须在订阅或输入前核对桌面批准的接收人。 */
export async function checkZbotPrivateMirror(
  scope: ZbotMirrorScope,
  bot: BotConfig,
  actor: BotActor,
  directory: ZbotDataDirectory | undefined,
  request = false,
): Promise<ZbotMirrorVerdict> {
  if (!isZbotWorkspace(scope.workspacePath)) return "allowed";
  if (
    !directory ||
    !scope.activeTaskId ||
    !/^(?:sess|session)_[a-zA-Z0-9._-]{1,180}$/.test(scope.activeTaskId) ||
    actor.chatType !== "private" ||
    !["feishu", "lark"].includes(bot.provider) ||
    actor.provider !== bot.provider ||
    bot.id !== actor.botId ||
    !bot.enabled ||
    !actor.providerUserId ||
    bot.providerUserId !== actor.providerUserId ||
    (scope.workspaceIdentity && scope.workspaceIdentity !== scope.workspacePath)
  )
    return "unavailable";
  const brainId = scope.activeTaskId;
  // 只有 Host 的用户级插件清单可以决定数据目录。用户可配置插件存储根，不能从消息提供的 cwd 直接读写文件。
  const root = await directory(scope.workspacePath);
  if (
    !root ||
    resolve(root) !== dirname(resolve(scope.workspacePath)) ||
    basename(root).toLowerCase() !== PLUGIN_ID
  )
    return "unavailable";
  const identity = createHash("sha256")
    .update(JSON.stringify([bot.provider, bot.id, bot.feishuAppId ?? "", actor.providerUserId]))
    .digest("hex");
  const owner = await readRecord(join(root, "feishu-owner-" + brainId + ".json"));
  if (owner)
    return owner.version === 1 && owner.brainId === brainId && owner.identity === identity
      ? "allowed"
      : "unavailable";
  if (request) {
    const recipient = actor.providerUserId.slice(-6);
    const label = [bot.name, actor.displayName, `…${recipient}`]
      .filter(Boolean)
      .join(" · ")
      .slice(0, 180);
    await atomicWritePrivateTextFile(
      join(root, "feishu-request.json"),
      JSON.stringify({
        version: 1,
        brainId,
        identity,
        nonce: randomUUID(),
        label,
        createdAt: Date.now(),
      }),
    );
  }
  return "confirm";
}

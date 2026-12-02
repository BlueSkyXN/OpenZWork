import type { BotActor, BotConfig } from "@zcode/shared";
import type { ZbotDataDirectory, ZbotMirrorScope } from "./contract.js";
import { checkZbotPrivateMirror } from "./index.js";

/** 投递只核准既有桌面绑定，创建配对请求由任务选择入口负责。 */
export async function canDeliverAssistantReply(
  scope: ZbotMirrorScope,
  bot: BotConfig,
  actor: BotActor,
  directory: ZbotDataDirectory,
) {
  return (await checkZbotPrivateMirror(scope, bot, actor, directory)) === "allowed";
}

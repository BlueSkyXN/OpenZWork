import { connectOrWake, openLocalUrl, startLocalChannel } from "@openzwork/zbot-plugin/transport";
import type {
  BotConfig,
  BotInboundMessage,
  BotProvider,
  BotProviderCallbackResult,
  BotsStateFile,
} from "@zcode/shared";
import type { ZbotDataDirectory, ZbotPrivateTarget } from "./contract.js";
import { checkZbotPrivateMirror, isZbotWorkspace } from "./identity.js";
import { isWorkspaceAllowed } from "../workspaceHelpers.js";
import { modelSelectionSchema } from "@zcode/shared";

export async function readZbotChannelModel(
  directory: ZbotDataDirectory | undefined,
  workspacePath: string,
  brainId: string,
) {
  const root = await directory?.(workspacePath);
  if (!root) throw new Error("请在桌面启用 Zbot 并确认会话授权。");
  const owner = await connectOrWake(root, "assistant");
  const selection = await owner.action("privateChannelModel", { brainId });
  return selection === null ? null : modelSelectionSchema.parse(selection);
}

export interface PrivateEventPorts {
  getBot(id: string): Promise<BotConfig | undefined>;
  getState(): Promise<BotsStateFile>;
  directory: ZbotDataDirectory;
  parse(provider: "feishu" | "lark", payload: unknown): BotInboundMessage[];
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** 路径、配置、所有者和 actor 均来源于本机事实或渠道解析结果，不能由事件指定其他目标。 */
export async function authorizePrivateEvent(
  ports: PrivateEventPorts,
  botId: string,
  provider: BotProvider,
  payload: unknown,
) {
  if (
    (provider !== "feishu" && provider !== "lark") ||
    !isRecord(payload) ||
    payload.botId !== botId
  )
    return;
  const parsed = ports.parse(provider, payload);
  if (parsed.length !== 1) return;
  const message = parsed[0]!;
  if (
    message.botId !== botId ||
    message.actor.chatType !== "private" ||
    message.senderType === "app" ||
    !message.actor.providerMessageId
  )
    return;
  const [bot, state] = await Promise.all([ports.getBot(botId), ports.getState()]);
  const scope = state.bots[botId];
  if (
    !bot?.feishuAppId ||
    bot.provider !== provider ||
    !scope ||
    scope.group ||
    !scope.privateBindingId ||
    !scope.activeTaskId ||
    !isZbotWorkspace(scope.workspacePath)
  )
    return;
  if (
    !isWorkspaceAllowed(
      scope.workspaceId ?? (scope.workspaceIdentity?.trim() || scope.workspacePath),
      bot.allowedWorkspaces,
    )
  )
    return;
  const root = await ports.directory(scope.workspacePath);
  if (
    !root ||
    (await checkZbotPrivateMirror(scope, bot, message.actor, async () => root)) !== "allowed"
  )
    return;
  return {
    root,
    brainId: scope.activeTaskId,
    binding: scope.privateBindingId,
    appId: bot.feishuAppId,
  };
}
export function createDesktopPrivateRelay(
  ports: PrivateEventPorts,
  deliver: (
    provider: BotProvider,
    payload: unknown,
    target: ZbotPrivateTarget,
  ) => Promise<BotProviderCallbackResult>,
) {
  let current: { root: string; handle: ReturnType<typeof startLocalChannel> } | undefined,
    closed = false;
  return {
    async listen(root: string) {
      if (closed) return;
      if (current) {
        if (current.root !== root) throw new Error("Zbot 数据目录已更换，请重启本机 Host。");
        await current.handle;
        return;
      }
      const handle = startLocalChannel(
        root,
        "",
        {
          invoke: async (method, args) => {
            if (
              closed ||
              method !== "deliver" ||
              typeof args.botId !== "string" ||
              (args.provider !== "feishu" && args.provider !== "lark")
            )
              throw new Error("私聊投递无效");
            const allowed = await authorizePrivateEvent(
              ports,
              args.botId,
              args.provider,
              args.payload,
            );
            if (
              !allowed ||
              allowed.root !== root ||
              allowed.brainId !== args.brainId ||
              allowed.binding !== args.binding ||
              allowed.appId !== args.appId
            )
              throw new Error("原私聊绑定已失效");
            return deliver(args.provider, args.payload, allowed);
          },
        },
        "private-channel",
      );
      current = { root, handle };
      try {
        await handle;
      } catch (error) {
        if (current?.handle === handle) current = undefined;
        throw error;
      }
    },
    async close() {
      closed = true;
      const previous = current;
      current = undefined;
      if (previous) await (await previous.handle).close();
    },
  };
}
export async function forwardPrivateEvent(
  ports: PrivateEventPorts,
  botId: string,
  provider: BotProvider,
  payload: unknown,
  wake?: () => Promise<void>,
  signal?: AbortSignal,
): Promise<BotProviderCallbackResult> {
  const auth = await authorizePrivateEvent(ports, botId, provider, payload);
  if (!auth) return { ok: true, replies: [] };
  const remote = await connectOrWake(
    auth.root,
    "private-channel",
    wake ?? (() => openLocalUrl("openzwork://zbot/open", signal)),
    30000,
    signal,
  );
  const latest = await authorizePrivateEvent(ports, botId, provider, payload);
  if (
    !latest ||
    latest.root !== auth.root ||
    latest.brainId !== auth.brainId ||
    latest.binding !== auth.binding ||
    latest.appId !== auth.appId
  )
    return { ok: true, replies: [] };
  return (await remote.action("deliver", {
    botId,
    provider,
    payload,
    brainId: auth.brainId,
    binding: auth.binding,
    appId: auth.appId,
  })) as BotProviderCallbackResult;
}

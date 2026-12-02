import { dirname } from "node:path";
import { withDataDirectoryUse } from "@zcode/shared/data-directory";
import { ZCODE_CREDENTIALS_FILE_ENV } from "@zcode/shared/credential-security";
import { setDataBaseDir } from "../../paths.js";
import { setTimeout as delay } from "node:timers/promises";
import { assistantDataPath, connectOrWake } from "@openzwork/zbot-plugin/transport";
import { isFeishuBotProvider, type BotConfig, type BotRuntimeInfo } from "@zcode/shared";
import { BotsRepo } from "../repo.js";
import { createCredentialService } from "../../credential/credentialService.js";
import { createFeishuChannelRuntime } from "../feishuChannelRuntime.js";
import { createFeishuBotProvider } from "../providers/feishuProvider.js";
import { createServiceLogger } from "../../logger/serviceLogger.js";
import { isWorkspaceAllowed } from "../workspaceHelpers.js";
import { checkZbotPrivateMirror, isZbotWorkspace } from "./identity.js";
import { forwardPrivateEvent, type PrivateEventPorts } from "./relay.js";

type ChannelDeps = Parameters<typeof createFeishuChannelRuntime>[0];
type GatewayPorts = Pick<
  ChannelDeps,
  "credentialService" | "acquireWebSocketLock" | "startWebSocket"
> & {
  repo: Pick<BotsRepo, "readConfig" | "readState">;
  wake?: () => Promise<void>;
  waitForRefresh?: (signal: AbortSignal) => Promise<void>;
};

/** 私聊接收器只持有飞书长连接，桌面就绪后原 BotsService 接纳消息和发送回执。 */
export async function runPrivateGateway(
  dataRoot: string,
  selector: string,
  signal: AbortSignal,
  onStatus: (message: string) => void,
  enabled: () => Promise<boolean>,
  ports?: GatewayPorts,
) {
  return withDataDirectoryUse(dataRoot, async () => {
    if (!ports) {
      // 与桌面同根，再创建会在构造时固定目录的 Bot 仓库和凭据服务。
      setDataBaseDir(dirname(dataRoot));
      delete process.env[ZCODE_CREDENTIALS_FILE_ENV];
    }
    await serve(
      assistantDataPath(dataRoot),
      selector,
      signal,
      onStatus,
      enabled,
      ports ?? { repo: new BotsRepo(), credentialService: createCredentialService() },
    );
  });
}

async function serve(
  root: string,
  selector: string,
  signal: AbortSignal,
  onStatus: (message: string) => void,
  enabled: () => Promise<boolean>,
  ports: GatewayPorts,
) {
  const { repo, credentialService } = ports;
  const { bots } = await repo.readConfig();
  const matches = bots.filter((bot) => isFeishuBotProvider(bot.provider) && bot.name === selector);
  const exact = bots.find((bot) => bot.id === selector);
  if (!exact && matches.length > 1)
    throw new Error(
      "多个飞书 Bot 使用这个名称，请指定 ID：" + matches.map((bot) => bot.id).join(", "),
    );
  const botId = exact?.id ?? matches[0]?.id ?? selector;
  const provider = createFeishuBotProvider({
    loadCredential: (key) => credentialService.load(key),
  });
  const directory = async () => ((await enabled()) ? root : undefined);
  const getBot = async (id: string) => (await repo.readConfig()).bots.find((bot) => bot.id === id);
  const events: PrivateEventPorts = {
    getBot,
    getState: () => repo.readState(),
    directory,
    parse: (_platform, payload) => provider.parseCallback(payload),
  };
  async function selected(): Promise<BotConfig | undefined> {
    const [bot, state] = await Promise.all([getBot(botId), repo.readState()]);
    const scope = state.bots[botId];
    if (
      !bot?.enabled ||
      !bot.providerUserId ||
      !bot.credentialRef ||
      !bot.feishuAppId ||
      !isFeishuBotProvider(bot.provider) ||
      !scope?.activeTaskId ||
      !scope.privateBindingId ||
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
    if (Object.values(state.bots).some((entry) => entry.botId === botId && entry.group?.enabled))
      throw new Error("此 Bot 同时服务群聊。为后台唤起选择已配对的专用私聊 Bot。");
    const actor = {
      botId,
      provider: bot.provider,
      providerUserId: bot.providerUserId,
      chatType: "private" as const,
    };
    return (await checkZbotPrivateMirror(scope, bot, actor, directory)) === "allowed"
      ? bot
      : undefined;
  }
  if (!(await selected()))
    throw new Error(
      "请先在同一桌面配置中启用 Zbot 和该飞书 Bot，确认私聊收件人，再通过 /task 绑定助理。",
    );
  let last: BotRuntimeInfo | undefined;
  let forwarding = 0;
  const runtime = createFeishuChannelRuntime({
    cardReplyMode: "deferred",
    credentialService,
    acquireWebSocketLock: ports.acquireWebSocketLock,
    startWebSocket: ports.startWebSocket,
    logger: createServiceLogger("zbot-channel"),
    ensureBotStorageMigrated: async () => {},
    readConfig: async () => {
      const bot = await selected();
      if (!bot) return { version: 3, bots: [] };
      // 首条冷启动消息可能仍等桌面回执；此时关闭 SDK 会中断正在处理的回调。
      if (!forwarding) {
        try {
          await connectOrWake(root, "private-channel", undefined, 30000, signal);
          return { version: 3, bots: [] };
        } catch {
          signal.throwIfAborted();
        }
      }
      return { version: 3, bots: [bot] };
    },
    statusSink: {
      getRuntimeStatus: () => last,
      setRuntimeStatus: (status) => {
        if (last?.status !== status.status) onStatus("Feishu " + status.status);
        last = status;
      },
    },
    summarizeCallbackPayload: () => "private-event",
    processProviderCallback: async (platform, event) => {
      forwarding++;
      try {
        return await forwardPrivateEvent(events, botId, platform, event, ports.wake, signal);
      } finally {
        forwarding--;
      }
    },
  });
  const wait =
    ports.waitForRefresh ??
    (async (signal: AbortSignal) => {
      await delay(10000, undefined, { signal });
    });
  onStatus("Zbot 私聊接收器已启动。Ctrl+C 停止。");
  try {
    while (!signal.aborted) {
      await runtime.refresh();
      await wait(signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await runtime.dispose();
  }
}

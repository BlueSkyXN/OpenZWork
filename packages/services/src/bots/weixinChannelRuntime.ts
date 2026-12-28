import type {
  BotConfig,
  BotInboundMessage,
  BotProviderCallbackResult,
  BotsConfigFile,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import { getWeixinUpdates } from "./providers/weixinProvider.js";
import {
  acquireWeixinPollingLock,
  assertBotCallbackSucceeded,
  BOT_RUNTIME_LOCK_RETRY_MS,
  createBotConnectionFingerprint,
  createLatestRuntimeRefreshQueue,
  getBotPollingRetryDelayMs,
  isBotConnectionCurrent,
  readCurrentBotConnection,
  type BotRuntimeLogger,
  type BotRuntimeStatusSink,
  waitFor,
} from "./channelRuntime.js";

interface WeixinChannelRuntimeDeps {
  runBackgroundTasks?: boolean;
  credentialService: Pick<ICredentialService, "load">;
  logger: BotRuntimeLogger;
  statusSink: BotRuntimeStatusSink;
  ensureBotStorageMigrated(): Promise<void>;
  readConfig(): Promise<BotsConfigFile>;
  readWeixinGetUpdatesBuf(botId: string): Promise<string | undefined>;
  writeWeixinGetUpdatesBuf(botId: string, buf: string, source?: BotConfig): Promise<void>;
  rememberInterrupted?(bot: BotConfig, messages: BotInboundMessage[]): Promise<void>;
  processProviderCallback(
    provider: "weixin",
    payload: unknown,
    received: BotConfig,
  ): Promise<BotProviderCallbackResult>;
  getUpdates?: typeof getWeixinUpdates;
  acquirePollingLock?: typeof acquireWeixinPollingLock;
}

export function createWeixinChannelRuntime(deps: WeixinChannelRuntimeDeps) {
  interface RuntimeEntry {
    controller: AbortController;
    inboundGeneration?: string;
    fingerprint: string;
    done: Promise<void>;
  }

  const runtimes = new Map<string, RuntimeEntry>();
  const refreshQueue = createLatestRuntimeRefreshQueue();

  async function getConnectionFingerprint(bot: BotConfig): Promise<string> {
    const credential = bot.credentialRef
      ? await deps.credentialService.load(bot.credentialRef)
      : null;
    return createBotConnectionFingerprint([
      bot.provider,
      // OW-P110：同批后续入站仍属于取得这批数据的连接。
      bot.inboundGeneration ?? "",
      bot.credentialRef ?? "",
      credential ?? "",
    ]);
  }

  async function pollBot(bot: BotConfig, signal: AbortSignal): Promise<void | "refresh"> {
    const token = bot.credentialRef
      ? await deps.credentialService.load(bot.credentialRef)
      : null;
    if (!token?.trim()) {
      deps.statusSink.setRuntimeStatus({
        botId: bot.id,
        provider: "weixin",
        status: "error",
        message: "Weixin bot token is missing.",
      });
      return;
    }

    let consecutiveFailures = 0;
    while (!signal.aborted) {
      let lock: Awaited<ReturnType<typeof acquireWeixinPollingLock>>;
      try {
        lock = await (deps.acquirePollingLock ?? acquireWeixinPollingLock)(
          token,
          bot.id,
        );
      } catch (error) {
        if (signal.aborted) return;
        // Bugfix：每个窗口都有独立 host。微信锁 I/O 失败必须退避重试，不能让后台 Promise 退出。
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "weixin",
          status: "error",
          message: `Weixin polling lock failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        await waitFor(5_000, signal);
        continue;
      }
      if (!lock) {
        if (signal.aborted) return;
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "weixin",
          status: "idle",
          message: "Weixin long polling is handled by another OpenZWork window.",
        });
        await waitFor(BOT_RUNTIME_LOCK_RETRY_MS, signal);
        continue;
      }
      try {
        // OW-P106：等待方可能先拿锁、后收到停用通知。先复核配置，失效时由 finally 释放锁。
        if (!(await isBotConnectionCurrent(bot, deps.readConfig, signal))) return "refresh";
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "weixin",
          status: "polling",
          // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
          message: "Weixin long polling is running.",
          messageId: "bots.runtime.weixinLongPollingRunning",
        });
        while (!signal.aborted) {
          const buf = await deps.readWeixinGetUpdatesBuf(bot.id);
          const result = await (deps.getUpdates ?? getWeixinUpdates)({
            bot,
            deps: { loadCredential: (key) => deps.credentialService.load(key) },
            buf,
            signal,
          });
          // OW-P106：停用后才返回的批次不进入回调，也不推进 buf。
          const batch = await readCurrentBotConnection(bot, deps.readConfig, signal);
          if (!batch) return "refresh";
          if ((result.rawMessageCount ?? 0) > 0 || result.messages.length > 0) {
            const attachmentCount = result.messages.reduce(
              (count, message) => count + (message.attachments?.length ?? 0),
              0,
            );
            // Bugfix 调试：微信附件可能没有文本，记录原始/解析数量来定位是否在 provider 层被过滤。
            deps.logger.debug(
              undefined,
              `weixin polling received bot=${bot.id} raw=${result.rawMessageCount ?? 0} parsed=${result.messages.length} attachments=${attachmentCount}`,
            );
            if (result.messages.length === 0) {
              // Bugfix 调试：只记录字段形状，不记录正文，定位微信图片/附件为何被过滤。
              deps.logger.debug(
                undefined,
                `weixin polling diagnostics bot=${bot.id} ${(result.rawMessageDiagnostics ?? []).join(" | ")}`,
              );
            }
          }
          const occurrences = new Map<string, number>();
          // OW-P110：保留已核实批次中尚未进入回调的稳定标识，旧连接不能提前确认整批。
          const interrupt = async (from: number) => {
            if (from < result.messages.length) await deps.rememberInterrupted?.(batch, result.messages.slice(from));
            return "refresh" as const;
          };
          for (const [index, inbound] of result.messages.entries()) {
            const received = await readCurrentBotConnection(bot, deps.readConfig, signal);
            if (!received) return await interrupt(index);
            // OW-P111：重拉同一游标时返回的批次可能增长。重复项按本次请求内的出现次数分开，
            // 不能用变化的返回游标识别原操作，也不能把该摘要当成可重试的工作台命令号。
            let anonymousKey: string | undefined;
            if (!inbound.actor.providerMessageId?.trim()) {
              const fingerprint = createBotConnectionFingerprint([
                bot.id, buf ?? "", inbound.actor.providerUserId, inbound.actor.chatId ?? "",
                inbound.text, JSON.stringify(inbound.attachments?.map((item) =>
                  [item.kind, item.providerFileId ?? item.id, item.dataBase64]) ?? []),
              ]);
              const occurrence = occurrences.get(fingerprint) ?? 0;
              occurrences.set(fingerprint, occurrence + 1);
              anonymousKey = createBotConnectionFingerprint([fingerprint, String(occurrence)]);
            }
            const callbackResult = await deps.processProviderCallback("weixin", {
              botId: bot.id,
              messages: [
                {
                  id: inbound.actor.providerMessageId,
                  text: inbound.text,
                  from: inbound.actor.providerUserId,
                  chatId: inbound.actor.chatId,
                  displayName: inbound.actor.displayName,
                  context_token: inbound.actor.providerContextToken,
                  // Bugfix: 微信轮询已经解析出的附件在重新包装给 callback 管线时不能丢。
                  // 否则纯图片消息会因为 text 为空、attachments 被吞而静默无响应。
                  attachments: inbound.attachments,
                },
              ],
              ...(result.buf ? { buf: result.buf } : {}),
              ...(anonymousKey ? { anonymousKey } : {}),
            }, received);
            if (!callbackResult.ok && !(await isBotConnectionCurrent(bot, deps.readConfig, signal))) return await interrupt(index + 1);
            assertBotCallbackSucceeded("Weixin", callbackResult);
          }
          if (result.buf) {
            // Bugfix: 微信 get_updates_buf 代表服务端游标，必须等本批消息全部进入业务处理后再持久化。
            // 之前先写游标再处理回复，进程在中途失败会跳过未完成消息，导致 AskUserQuestion 回复顺序错乱或丢失。
            // OW-P109：迟到的整批确认只能提交给取得该批次的账号。
            await deps.writeWeixinGetUpdatesBuf(bot.id, result.buf, bot);
          }
          consecutiveFailures = 0;
          deps.statusSink.setRuntimeStatus({
            botId: bot.id,
            provider: "weixin",
            status: "polling",
            // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
            message: "Weixin long polling is running.",
            messageId: "bots.runtime.weixinLongPollingRunning",
          });
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        consecutiveFailures += 1;
        const retryDelayMs = getBotPollingRetryDelayMs(consecutiveFailures);
        // Bugfix：游标提交失败原来只改运行状态、不写日志，并每 5 秒用旧游标无限重拉；
        // 线上同一条消息被重投约 23 小时，日志里看不到原因。失败必须可见，并按退避降低重拉频率。
        deps.logger.warn(
          undefined,
          `weixin polling failed bot=${bot.id} failures=${consecutiveFailures} retryInMs=${retryDelayMs}: ${message}`,
        );
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "weixin",
          status: "error",
          message: `Weixin polling failed: ${message}`,
        });
        await waitFor(retryDelayMs, signal);
      } finally {
        // Bugfix：微信 buf 是第三方队列确认点；只有持锁 owner 能消费和写入，退出时必须释放给其他 host 接管。
        await lock.release().catch((error: unknown) => {
          deps.logger.debug(
            undefined,
            `release Weixin polling lock failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
  }

  async function stopPolling(botId: string): Promise<void> {
    const runtime = runtimes.get(botId);
    runtime?.controller.abort();
    if (runtime) {
      await runtime.done;
      if (runtimes.get(botId) === runtime) {
        runtimes.delete(botId);
      }
    }
    const previous = deps.statusSink.getRuntimeStatus(botId);
    if (previous) {
      deps.statusSink.setRuntimeStatus({
        ...previous,
        status: "idle",
        messageId: "bots.runtime.weixinLongPollingStopped",
        message: "Weixin long polling is stopped.",
      });
    }
  }

  function startPolling(bot: BotConfig, fingerprint: string): void {
    if (runtimes.has(bot.id)) {
      return;
    }
    const controller = new AbortController();
    deps.statusSink.setRuntimeStatus({
      botId: bot.id,
      provider: "weixin",
      status: "polling",
      messageId: "bots.runtime.weixinLongPollingStarting",
      message: "Weixin long polling is starting.",
    });
    const runtime: RuntimeEntry = {
      controller,
      inboundGeneration: bot.inboundGeneration,
      fingerprint,
      done: Promise.resolve(),
    };
    runtime.done = pollBot(bot, controller.signal).finally(() => {
      if (runtimes.get(bot.id) === runtime) {
        runtimes.delete(bot.id);
        const previous = deps.statusSink.getRuntimeStatus(bot.id);
        if (previous?.status === "polling") {
          deps.statusSink.setRuntimeStatus({
            botId: bot.id,
            provider: "weixin",
            status: "idle",
            messageId: "bots.runtime.weixinLongPollingStopped",
            message: "Weixin long polling is stopped.",
          });
        }
      }
    }).then((result) => {
      // 旧实例退出后再刷新，避免快速重新启用时复用正在退出的实例。
      if (result === "refresh" && !controller.signal.aborted) scheduleRefresh();
    });
    runtimes.set(bot.id, runtime);
  }

  async function reconcile(
    config: BotsConfigFile | undefined,
    isLatest: () => boolean,
  ): Promise<void> {
    await refreshQueue.trackStorage(deps.ensureBotStorageMigrated());
    if (!isLatest()) return;
    // Bot secret prefix migration may commit a fresh config while the initial refresh is queued.
    const currentConfig = await refreshQueue.trackStorage(deps.readConfig());
    if (!isLatest()) {
      return;
    }
    const activeWeixinIds = new Set(
      currentConfig.bots
        .filter(
          (bot) =>
            bot.provider === "weixin" && bot.enabled && bot.credentialRef,
        )
        .map((bot) => bot.id),
    );
    for (const botId of runtimes.keys()) {
      if (!activeWeixinIds.has(botId)) {
        await stopPolling(botId);
        if (!isLatest()) {
          return;
        }
      }
    }
    for (const bot of currentConfig.bots) {
      if (bot.provider === "weixin" && bot.enabled && bot.credentialRef) {
        const fingerprint = await getConnectionFingerprint(bot);
        if (!isLatest()) {
          return;
        }
        const runtime = runtimes.get(bot.id);
        if (runtime && runtime.fingerprint !== fingerprint) {
          // Bugfix: 微信凭据更新后旧 getupdates 循环仍闭包持有旧 BotConfig。
          // 串行等待旧请求退出后再接管，避免旧账号继续消费或新旧游标并发推进。
          await stopPolling(bot.id);
          if (!isLatest()) {
            return;
          }
        }
        startPolling(bot, fingerprint);
      } else if (bot.provider === "weixin" && !bot.enabled) {
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "weixin",
          status: "disabled",
          messageId: "bots.runtime.botDisabled",
          message: "Bot is disabled.",
        });
      }
    }
  }

  function refresh(config?: BotsConfigFile): Promise<void> {
    return refreshQueue.enqueue((isLatest) => reconcile(config, isLatest));
  }

  function scheduleRefresh(config?: BotsConfigFile): void {
    if (deps.runBackgroundTasks === false) {
      // 修复原因：配置变更后的微信 long polling 属于本地桌面 host 后台任务；
      // attached remote 仅应暴露远端文件/agent 控制面。
      return;
    }
    void refresh(config).catch((error: unknown) => {
      deps.logger.warn(
        undefined,
        `refresh Weixin polling failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async function dispose(): Promise<void> {
    // OW-P112：先阻止排队的刷新再读配置，再并行收尾已经开始的读取和接收锁。
    const storage = refreshQueue.pause();
    const activeRuntimes = [...runtimes.values()];
    for (const runtime of activeRuntimes) {
      runtime.controller.abort();
    }
    // Bugfix：微信 buf 只能由锁 owner 提交；销毁必须等待请求退出和 finally 释放锁后才完成。
    await Promise.allSettled([storage, ...activeRuntimes.map((runtime) => runtime.done)]);
    for (const [botId, runtime] of runtimes) {
      if (activeRuntimes.includes(runtime)) {
        runtimes.delete(botId);
      }
    }
  }

  return {
    dispose,
    // OW-P110：恢复检查只比较正在接收或等锁的实例，不读取凭据或重新登记菜单。
    hasCurrentGeneration: (bot: BotConfig) => runtimes.get(bot.id)?.inboundGeneration === bot.inboundGeneration,
    resume: refreshQueue.resume,
    refresh,
    scheduleRefresh,
    stopPolling,
  };
}

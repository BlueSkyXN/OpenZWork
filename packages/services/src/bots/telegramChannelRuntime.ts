import type {
  BotConfig,
  BotInboundMessage,
  BotProviderCallbackResult,
  BotsConfigFile,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { BotProviderAdapter } from "./providers/types.js";
import {
  fetchBotProvider,
  fetchBotProviderJson,
} from "./providers/providerRequest.js";
import {
  acquireTelegramPollingLock,
  assertBotCallbackSucceeded,
  BOT_RUNTIME_LOCK_RETRY_MS,
  createBotConnectionFingerprint,
  createLatestRuntimeRefreshQueue,
  getBotPollingRetryDelayMs,
  isBotConnectionCurrent,
  processPollingBatch,
  readCurrentBotConnection,
  type BotRuntimeLogger,
  type BindingReady,
  type BotRuntimeStatusSink,
  waitFor,
} from "./channelRuntime.js";

interface TelegramGetUpdatesResponse {
  ok: boolean;
  result?: unknown[];
  description?: string;
}

// Telegram 服务端长轮询最多等待 25 秒；客户端额外预留传输时间，但必须覆盖响应体读取，
// 避免半开连接永久占用 polling lock，导致配置刷新无法接管 runtime。
const TELEGRAM_LONG_POLL_REQUEST_TIMEOUT_MS = 40_000;
const TELEGRAM_MENU_DELETE_MAX_ATTEMPTS = 3;

// OW-P115：与轮询锁按同一份有效凭据区分队列。接收代次、绑定人和凭据引用变化都不说明换了队列。
export function telegramQueueFingerprint(token: string): string {
  return createBotConnectionFingerprint(["telegram-polling", token.trim()]);
}

export interface TelegramPollingSource {
  queueFingerprint: string;
  onFirstBinding: (providerUserId: string) => void;
}

interface TelegramChannelRuntimeDeps {
  onBindingReady?: BindingReady;
  runBackgroundTasks?: boolean;
  credentialService: Pick<ICredentialService, "load">;
  telegramProvider: BotProviderAdapter | null;
  logger: BotRuntimeLogger;
  statusSink: BotRuntimeStatusSink;
  ensureBotStorageMigrated(): Promise<void>;
  readConfig(): Promise<BotsConfigFile>;
  readTelegramOffset(botId: string): Promise<number | undefined>;
  writeTelegramOffset(botId: string, offset: number, source?: BotConfig): Promise<void>;
  rememberInterrupted?(bot: BotConfig, messages: BotInboundMessage[]): Promise<void>;
  processProviderCallback(
    provider: "telegram",
    payload: unknown,
    received: BotConfig,
    source: TelegramPollingSource,
  ): Promise<BotProviderCallbackResult>;
  acquirePollingLock?: typeof acquireTelegramPollingLock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createTelegramChannelRuntime(deps: TelegramChannelRuntimeDeps) {
  interface RuntimeEntry {
    controller: AbortController;
    inboundGeneration?: string;
    credentialRef?: string;
    fingerprint: string;
    done: Promise<void>;
  }

  const runtimes = new Map<string, RuntimeEntry>();
  const refreshQueue = createLatestRuntimeRefreshQueue();
  // OW-P057：命令菜单独立于轮询锁；仅跟踪本 Host 已登记的凭据，冷启动的停用配置没有菜单要清理。
  const registeredMenus = new Map<string, {
    fingerprint: string;
    commands: string;
    deleteAttempts: number;
    retry?: ReturnType<typeof setTimeout>;
  }>();
  let menuGeneration = 0;

  function forgetMenu(botId: string): void {
    clearTimeout(registeredMenus.get(botId)?.retry);
    registeredMenus.delete(botId);
  }

  async function readConnection(bot: BotConfig) {
    const credential = bot.credentialRef
      ? await deps.credentialService.load(bot.credentialRef)
      : null;
    const fingerprint = createBotConnectionFingerprint([
      bot.provider,
      // OW-P110：重新启用必须重建旧轮询。
      bot.inboundGeneration ?? "",
      bot.credentialRef ?? "",
      credential ?? "",
    ]);
    return { credential, fingerprint };
  }

  async function syncCommands(bot: BotConfig, credential?: string): Promise<boolean> {
    if (deps.runBackgroundTasks === false || !deps.telegramProvider?.syncCommands) return false;
    try {
      await deps.telegramProvider.syncCommands(bot, credential);
      return true;
    } catch (error) {
      deps.logger.warn(
        undefined,
        `sync Telegram commands failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async function clearDisabledMenu(bot: BotConfig, isLatest: () => boolean): Promise<void> {
    const menu = registeredMenus.get(bot.id);
    if (!menu || menu.retry) return;
    const { credential, fingerprint } = await readConnection(bot);
    if (!isLatest()) return;
    if (!credential || fingerprint !== menu.fingerprint) {
      forgetMenu(bot.id);
      return;
    }

    menu.deleteAttempts++;
    const cleared = await syncCommands(bot, credential);
    if (registeredMenus.get(bot.id) !== menu) return;
    if (cleared || menu.deleteAttempts >= TELEGRAM_MENU_DELETE_MAX_ATTEMPTS) {
      forgetMenu(bot.id);
      return;
    }
    // OW-P057：失败后只重试该菜单。重新读配置和凭据，避免定时器清掉已重新启用或换号的菜单。
    menu.retry = setTimeout(() => {
      menu.retry = undefined;
      void refreshQueue.afterPending(async (isCurrent) => {
        if (!isCurrent() || registeredMenus.get(bot.id) !== menu) return;
        const config = await refreshQueue.trackStorage(deps.readConfig());
        const current = config.bots.find((item) => item.id === bot.id);
        if (isCurrent() && current?.provider === "telegram" && !current.enabled) {
          await clearDisabledMenu(current, isCurrent);
        }
      }).catch((error: unknown) => {
        deps.logger.warn(undefined, `retry Telegram menu cleanup failed bot=${bot.id}: ${String(error)}`);
      });
    }, getBotPollingRetryDelayMs(menu.deleteAttempts));
    menu.retry.unref();
  }

  async function pollBot(bot: BotConfig, signal: AbortSignal): Promise<void | "refresh"> {
    const token = bot.credentialRef
      ? await deps.credentialService.load(bot.credentialRef)
      : null;
    if (!token?.trim()) {
      deps.statusSink.setRuntimeStatus({
        botId: bot.id,
        provider: "telegram",
        status: "error",
        messageId: "bots.runtime.telegramTokenMissing",
        message: "Telegram bot token is missing.",
      });
      return;
    }

    const queueFingerprint = telegramQueueFingerprint(token);
    let consecutiveFailures = 0;
    while (!signal.aborted) {
      let lock: Awaited<ReturnType<typeof acquireTelegramPollingLock>>;
      try {
        lock = await (deps.acquirePollingLock ?? acquireTelegramPollingLock)(
          token,
          bot.id,
        );
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        // Bugfix: 锁目录/rename 的瞬时 I/O 异常发生在轮询 try 之外时会终止后台 Promise。
        // 锁也是 runtime 生命周期的一部分，必须可观测、可取消地退避重试。
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "error",
          message: `Telegram polling lock failed: ${error instanceof Error ? error.message : String(error)}`,
          offset: await deps.readTelegramOffset(bot.id),
        });
        await waitFor(5_000, signal);
        continue;
      }
      if (!lock) {
        if (signal.aborted) return;
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "idle",
          messageId: "bots.runtime.telegramLongPollingHandledElsewhere",
          message: "Telegram long polling is handled by another OpenZWork window.",
          offset: await deps.readTelegramOffset(bot.id),
        });
        await waitFor(BOT_RUNTIME_LOCK_RETRY_MS, signal);
        continue;
      }
      // OW-P112：拿锁和设置 polling 都早于真正收包。失败退避时不能继续签发。
      let retire: (() => void) | undefined;
      try {
        // OW-P106：等待方可能先拿锁、后收到停用通知。先复核配置，失效时由 finally 释放锁。
        if (!(await isBotConnectionCurrent(bot, deps.readConfig, signal))) return "refresh";
        try {
          await fetchBotProvider(
            `https://api.telegram.org/bot${token}/deleteWebhook`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ drop_pending_updates: false }),
              signal,
            },
          );
        } catch {
          if (signal.aborted) {
            return;
          }
        }
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "polling",
          // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
          message: "Telegram long polling is running.",
          messageId: "bots.runtime.telegramLongPollingRunning",
          offset: await deps.readTelegramOffset(bot.id),
        });

        while (!signal.aborted) {
          const offset = await deps.readTelegramOffset(bot.id);
          const response =
            await fetchBotProviderJson<TelegramGetUpdatesResponse>(
              `https://api.telegram.org/bot${token}/getUpdates`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  timeout: 25,
                  ...(offset !== undefined ? { offset } : {}),
                  allowed_updates: ["message", "callback_query"],
                }),
                signal,
              },
              TELEGRAM_LONG_POLL_REQUEST_TIMEOUT_MS,
            );
          // OW-P106：停用后才返回的批次不进入回调，也不推进 offset。
          const batch = await readCurrentBotConnection(bot, deps.readConfig, signal);
          if (!batch) return "refresh";
          if (!response.ok) {
            retire?.();
            retire = undefined;
            deps.statusSink.setRuntimeStatus({
              botId: bot.id,
              provider: "telegram",
              status: "error",
              message:
                response.status === 409
                  ? "Telegram token is already used by another polling client."
                  : `Telegram getUpdates failed: HTTP ${response.status}`,
              offset,
            });
            await waitFor(response.status === 409 ? 10_000 : 5_000, signal);
            continue;
          }
          const payload = response.payload;
          if (payload?.ok !== true || !Array.isArray(payload.result)) {
            retire?.();
            retire = undefined;
            deps.statusSink.setRuntimeStatus({
              botId: bot.id,
              provider: "telegram",
              status: "error",
              message:
                payload?.description ??
                "Telegram getUpdates returned an invalid response.",
              offset,
            });
            await waitFor(5_000, signal);
            continue;
          }
          // OW-P110：仅接续本批实际完成的首次绑定。停用后再读配置，可能已经换了账号或接收人。
          let scope = batch;
          const onFirstBinding = (providerUserId: string) => {
            if (!scope.providerUserId) scope = { ...batch, providerUserId };
          };
          // OW-P110、OW-P112：停用后不再签发，已核实批次中未进入回调的消息仍由批次收尾处理。
          if (!signal.aborted && lock.nonce) retire ??= deps.onBindingReady?.(bot, lock.nonce, signal);
          const receive = () => readCurrentBotConnection(bot, deps.readConfig, signal);
          const complete = await processPollingBatch(payload.result, receive, async (update, received) => {
            const updateId =
              isRecord(update) && typeof update.update_id === "number"
                ? update.update_id
                : null;
            const callbackResult = await deps.processProviderCallback("telegram", {
              botId: bot.id,
              update,
            }, received, { queueFingerprint, onFirstBinding });
            if (!callbackResult.ok && !(await isBotConnectionCurrent(bot, deps.readConfig, signal))) return false;
            assertBotCallbackSucceeded("Telegram", callbackResult);
            if (updateId !== null) {
              // Bugfix: offset 是 Telegram 外部队列的消费确认点。业务回调失败前推进会让
              // 用户消息、权限和 elicitation 响应永久跳过；成功后逐条提交才能安全重试。
              // OW-P109：处理期间可能已经换号，提交游标必须携带原轮询账号。
              await deps.writeTelegramOffset(bot.id, updateId + 1, bot);
            }
            return true;
          }, (remaining) => deps.rememberInterrupted?.(scope, remaining.flatMap(
            (update) => deps.telegramProvider?.parseCallback({ botId: bot.id, update }) ?? [],
          )));
          if (!complete) return "refresh";
          if (signal.aborted) return;
          consecutiveFailures = 0;
          deps.statusSink.setRuntimeStatus({
            botId: bot.id,
            provider: "telegram",
            status: "polling",
            // 修复：运行状态会直接展示到 UI。补充 messageId，让前端按当前语言渲染，message 仅作为旧版本兜底。
            message: "Telegram long polling is running.",
            messageId: "bots.runtime.telegramLongPollingRunning",
            offset: await deps.readTelegramOffset(bot.id),
          });
        }
      } catch (error) {
        retire?.();
        if (signal.aborted) {
          return;
        }
        consecutiveFailures += 1;
        const retryDelayMs = getBotPollingRetryDelayMs(consecutiveFailures);
        // Bugfix：回调或 offset 提交失败原来连错误都丢弃，并每 5 秒无限重试同一 update；
        // 与微信同一缺陷。失败必须写日志，并按退避降低重试频率。
        deps.logger.warn(
          undefined,
          `telegram polling failed bot=${bot.id} failures=${consecutiveFailures} retryInMs=${retryDelayMs}: ${error instanceof Error ? error.message : String(error)}`,
        );
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
          status: "error",
          messageId: "bots.runtime.telegramPollingFailedRetrying",
          message: "Telegram polling failed; retrying.",
          offset: await deps.readTelegramOffset(bot.id),
        });
        await waitFor(retryDelayMs, signal);
      } finally {
        retire?.();
        await lock.release().catch((error: unknown) => {
          deps.logger.debug(
            undefined,
            `release Telegram polling lock failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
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
        messageId: "bots.runtime.telegramLongPollingStopped",
        message: "Telegram long polling is stopped.",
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
      provider: "telegram",
      status: "polling",
      messageId: "bots.runtime.telegramLongPollingStarting",
      message: "Telegram long polling is starting.",
    });
    const runtime: RuntimeEntry = {
      controller,
      inboundGeneration: bot.inboundGeneration,
      credentialRef: bot.credentialRef,
      fingerprint,
      done: Promise.resolve(),
    };
    runtime.done = pollBot(bot, controller.signal).catch((error: unknown) => {
      // Bugfix: 后台 runtime 的最终 Promise 必须显式收口，避免异常升级为 host 未处理 rejection。
      deps.logger.warn(
        undefined,
        `Telegram polling stopped unexpectedly bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }).finally(() => {
      if (runtimes.get(bot.id) === runtime) {
        runtimes.delete(bot.id);
        const previous = deps.statusSink.getRuntimeStatus(bot.id);
        if (previous?.status === "polling") {
          deps.statusSink.setRuntimeStatus({
            botId: bot.id,
            provider: "telegram",
            status: "idle",
            messageId: "bots.runtime.telegramLongPollingStopped",
            message: "Telegram long polling is stopped.",
            offset: previous.offset,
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
    // Bugfix: polling 游标和微信 buf 会写入 bot-state.v3.json。
    // 启动轮询前必须先完成旧 state 迁移，否则迁移写回可能覆盖刚更新的第三方游标。
    await refreshQueue.trackStorage(deps.ensureBotStorageMigrated());
    if (!isLatest()) return;
    // Bot secret prefix migration may commit a fresh config while the initial refresh is queued.
    const currentConfig = await refreshQueue.trackStorage(deps.readConfig());
    if (!isLatest()) {
      return;
    }
    for (const id of registeredMenus.keys()) {
      if (!currentConfig.bots.some((bot) => bot.id === id && bot.provider === "telegram" && bot.credentialRef)) {
        forgetMenu(id);
      }
    }
    const activeTelegramIds = new Set(
      currentConfig.bots
        .filter(
          (bot) =>
            bot.provider === "telegram" && bot.enabled && bot.credentialRef,
        )
        .map((bot) => bot.id),
    );
    for (const botId of runtimes.keys()) {
      if (!activeTelegramIds.has(botId)) {
        await stopPolling(botId);
        if (!isLatest()) {
          return;
        }
      }
    }
    for (const bot of currentConfig.bots) {
      if (bot.provider === "telegram" && bot.enabled && bot.credentialRef) {
        const { credential, fingerprint } = await readConnection(bot);
        if (!isLatest()) return;
        const menu = registeredMenus.get(bot.id);
        if (menu?.fingerprint === fingerprint) {
          clearTimeout(menu.retry);
          menu.retry = undefined;
          menu.deleteAttempts = 0;
        } else {
          forgetMenu(bot.id);
        }
        // OW-P106：其他窗口保存时也会触发刷新。只复用仍在线且已成功登记的同账号同命令菜单。
        const commands = JSON.stringify(bot.allowedCommands);
        const registered = runtimes.has(bot.id) && menu?.fingerprint === fingerprint &&
          menu.commands === commands;
        // 恢复后可重新接收，旧一轮的菜单回执不能重新登记到新一轮。
        const generation = menuGeneration;
        if (!registered && credential?.trim() && (await syncCommands(bot, credential)) && generation === menuGeneration) {
          registeredMenus.set(bot.id, { fingerprint, commands, deleteAttempts: 0 });
        }
        if (!isLatest()) {
          return;
        }
        const runtime = runtimes.get(bot.id);
        if (runtime && runtime.fingerprint !== fingerprint) {
          // Bugfix: Bot id 不变不代表连接身份不变。必须等旧 token 的轮询和锁完全退出，
          // 再启动新凭据，避免配置已更新但后台仍消费旧账号或两个实例短暂并行。
          await stopPolling(bot.id);
          if (!isLatest()) {
            return;
          }
        }
        startPolling(bot, fingerprint);
      } else if (bot.provider === "telegram" && !bot.enabled) {
        await clearDisabledMenu(bot, isLatest);
        if (!isLatest()) return;
        deps.statusSink.setRuntimeStatus({
          botId: bot.id,
          provider: "telegram",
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
      // 修复原因：配置变更后的轮询刷新也是 bot runtime 后台任务；
      // attached remote 不能绕过构造期保护启动 Telegram polling。
      return;
    }
    void refresh(config).catch((error: unknown) => {
      deps.logger.warn(
        undefined,
        `refresh Telegram polling failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async function dispose(): Promise<void> {
    menuGeneration += 1;
    // OW-P112：先阻止排队的刷新再读配置，再并行收尾已经开始的读取和接收锁。
    const storage = refreshQueue.pause();
    for (const id of registeredMenus.keys()) forgetMenu(id);
    const activeRuntimes = [...runtimes.values()];
    for (const runtime of activeRuntimes) {
      runtime.controller.abort();
    }
    // Bugfix：服务销毁返回前必须等长轮询退出并释放 token 锁，避免新 host 被迫等待下一轮重试。
    await Promise.allSettled([storage, ...activeRuntimes.map((runtime) => runtime.done)]);
    for (const [botId, runtime] of runtimes) {
      if (activeRuntimes.includes(runtime)) {
        runtimes.delete(botId);
      }
    }
  }

  return {
    dispose,
    // OW-P110、OW-P106：恢复检查只比较正在接收或等锁的实例，不读取凭据或重新登记菜单；凭据引用变化也要触发重建。
    hasCurrentGeneration: (bot: BotConfig) => {
      const runtime = runtimes.get(bot.id);
      return !!runtime &&
        runtime.inboundGeneration === bot.inboundGeneration &&
        runtime.credentialRef === bot.credentialRef;
    },
    hasRuntime: (botId: string) => runtimes.has(botId),
    resume: refreshQueue.resume,
    refresh,
    scheduleRefresh,
    stopPolling,
    syncCommands,
  };
}

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BotConfig, BotProviderCallbackResult, BotRuntimeInfo, BotsConfigFile } from "@zcode/shared";
import { getAppConfigDir } from "../paths.js";

export const BOT_RUNTIME_LOCK_RETRY_MS = 10_000;
export const BOT_RUNTIME_LOCK_LEASE_MS = 30_000;
const BOT_RUNTIME_LOCK_HEARTBEAT_MS = 10_000;
const BOT_RUNTIME_LOCK_CLEANUP_RETRY_DELAYS_MS = [100, 250, 500] as const;
const BOT_POLLING_RETRY_BASE_MS = 5_000;
const BOT_POLLING_RETRY_MAX_MS = 5 * 60_000;

export interface BotRuntimeLogger {
  debug(traceId: string | undefined, message: string): void;
  info(traceId: string | undefined, message: string): void;
  warn(traceId: string | undefined, message: string): void;
}

export interface BotRuntimeStatusSink {
  getRuntimeStatus(botId: string): BotRuntimeInfo | undefined;
  setRuntimeStatus(status: BotRuntimeInfo): void;
}

export function createBotConnectionFingerprint(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function assertBotCallbackSucceeded(
  provider: string,
  result: BotProviderCallbackResult,
): void {
  if (result.ok) {
    return;
  }
  // Bugfix: provider callback 以返回值表达可恢复的业务失败，不一定 reject。
  // 外部消费游标只能在 ok=true 后提交，否则瞬时失败会被错误确认并永久丢消息。
  throw new Error(`${provider} callback failed: status=${result.status ?? "unknown"}`);
}

/** 轮询连续失败的重试间隔：第 1 次 5 秒，之后每次翻倍，最长 5 分钟。 */
export function getBotPollingRetryDelayMs(consecutiveFailures: number): number {
  return Math.min(
    BOT_POLLING_RETRY_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1),
    BOT_POLLING_RETRY_MAX_MS,
  );
}

export function createLatestRuntimeRefreshQueue() {
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();
  let paused = false;
  let storage: Promise<unknown> | undefined;

  function append(reconcile: (isLatest: () => boolean) => Promise<void>, currentGeneration: number) {
    if (paused) return Promise.resolve();
    const isLatest = () => !paused && currentGeneration === generation;
    const result = queue.then(() => isLatest() ? reconcile(isLatest) : undefined);
    // 一轮失败后仍允许后续刷新继续。
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    enqueue(reconcile: (isLatest: () => boolean) => Promise<void>): Promise<void> {
      return append(reconcile, ++generation);
    },
    // OW-P057：单个菜单的重试排在配置刷新之后，不能使整轮配置的其他机器人失效。
    afterPending(reconcile: (isLatest: () => boolean) => Promise<void>): Promise<void> {
      return append(reconcile, generation);
    },
    // OW-P112：刷新串行执行，同一时刻至多一次存储访问。只等已开始的本机读写，
    // 不把菜单同步、凭据查询等外部工作并入关闭等待。失效后不能进入下一段存储访问。
    async trackStorage<T>(work: Promise<T>): Promise<T> {
      storage = work;
      try {
        return await work;
      } finally {
        storage = undefined;
      }
    },
    pause() {
      paused = true;
      generation += 1;
      return storage;
    },
    resume() {
      paused = false;
    },
  };
}

interface BotRuntimeLockOwner {
  pid: number;
  botId: string;
  nonce: string;
  createdAt: number;
}

export interface BotRuntimeLock {
  readonly nonce?: string;
  release(): Promise<void>;
}

// OW-P112：绑定签发核对实际账号锁和租约，不能从运行状态文案推断接收窗口。
export async function readBindingLease(bot: BotConfig, load: (key: string) => Promise<string | null>) {
  const telegram = bot.provider === "telegram";
  if (!bot.enabled || !bot.credentialRef || (!telegram && bot.provider !== "feishu" && bot.provider !== "lark")) return;
  const key = telegram ? await load(bot.credentialRef) : bot.feishuAppId;
  if (!key?.trim()) return;
  const path = getBotRuntimeLockPath(telegram ? "telegram-polling" : `${bot.provider}-websocket`, key);
  const botId = bot.id;
  const lease = await liveBindingLease(path, botId);
  if (!lease) return;
  return {
    ...lease,
    // OW-P112：只复查当时持有的账号锁，不让页面持有账号标识或从状态刷新重复读取凭据。
    async isCurrent() {
      const current = await liveBindingLease(path, botId);
      return current?.pid === lease.pid && current.nonce === lease.nonce;
    },
  };
}

async function liveBindingLease(path: string, botId: string) {
  const owner = await readBotRuntimeLockOwner(path);
  if (!owner || owner.botId !== botId || !isProcessAlive(owner.pid)) return;
  const leaseAt = await readBotRuntimeLockLeaseAt(path, owner.nonce);
  if (leaseAt > 0 && Date.now() - leaseAt < BOT_RUNTIME_LOCK_LEASE_MS) {
    return { pid: owner.pid, nonce: owner.nonce };
  }
}

// OW-P112：长连接在 SDK 通知重连前就可能进入关闭握手，签发方须能即时复核。
export type BindingReady = (bot: BotConfig, nonce: string, signal: AbortSignal, isOpen?: () => boolean) => () => void;

// OW-P106：新入站也可能先于文件通知到达，按已提交的开关和连接身份决定能否交给业务层。
export async function isBotConnectionCurrent(
  bot: BotConfig,
  readConfig: () => Promise<BotsConfigFile>,
  signal: AbortSignal,
): Promise<boolean> {
  return Boolean(await readCurrentBotConnection(bot, readConfig, signal));
}

// OW-P110：传递逐条接收时已核实的配置。首次绑定会改变本人身份，不能一直用连接启动时的用户。
export async function readCurrentBotConnection(
  bot: BotConfig,
  readConfig: () => Promise<BotsConfigFile>,
  signal: AbortSignal,
): Promise<BotConfig | undefined> {
  if (signal.aborted) return;
  const current = (await readConfig()).bots.find((item) => item.id === bot.id);
  if (!signal.aborted && current?.enabled && current.inboundGeneration === bot.inboundGeneration &&
      current.provider === bot.provider && current.credentialRef === bot.credentialRef &&
      current.feishuAppId === bot.feishuAppId &&
      (bot.provider !== "weixin" || current.providerUserId === bot.providerUserId)) return current;
}

// OW-P110：当前消息一旦交给回调，接收结果就由回调负责。回复或游标写入抛错也必须在释放
// 轮询锁前核对未交给回调的部分。是否确因停用而中断，由服务按原账号和接收代次判断。
export async function processPollingBatch<T>(
  items: readonly T[],
  receive: () => Promise<BotConfig | undefined>,
  dispatch: (item: T, received: BotConfig) => Promise<boolean>,
  onRemaining: (remaining: T[]) => Promise<void> | undefined,
): Promise<boolean> {
  let next = 0;
  try {
    while (next < items.length) {
      const received = await receive();
      if (!received) return false;
      const item = items[next]!;
      next += 1;
      if (!(await dispatch(item, received))) return false;
    }
    return true;
  } finally {
    if (next < items.length) await onRemaining(items.slice(next));
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function isBotRuntimeLockConflictError(error: unknown): boolean {
  return (
    isNodeError(error) &&
    (error.code === "EEXIST" ||
      error.code === "ENOTEMPTY" ||
      error.code === "EISDIR" ||
      error.code === "EPERM")
  );
}

function isBotRuntimeLockCleanupRetryable(error: unknown): boolean {
  return (
    isNodeError(error) &&
    (error.code === "EPERM" ||
      error.code === "EBUSY" ||
      error.code === "ENOTEMPTY")
  );
}

async function removeBotRuntimeLockPath(lockPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(lockPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const delay = BOT_RUNTIME_LOCK_CLEANUP_RETRY_DELAYS_MS[attempt];
      if (!isBotRuntimeLockCleanupRetryable(error) || delay === undefined) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

function getBotRuntimeLockPath(namespace: string, lockKey: string): string {
  const lockHash = createHash("sha256").update(lockKey.trim()).digest("hex");
  return join(getAppConfigDir(), "bots-runtime-locks", namespace, `${lockHash}.lock`);
}

async function readBotRuntimeLockOwner(lockPath: string): Promise<BotRuntimeLockOwner | null> {
  try {
    const raw = JSON.parse(
      await readFile(join(lockPath, "owner.json"), "utf-8"),
    ) as Partial<BotRuntimeLockOwner>;
    return typeof raw.pid === "number" &&
      typeof raw.botId === "string" &&
      typeof raw.nonce === "string"
      ? {
          pid: raw.pid,
          botId: raw.botId,
          nonce: raw.nonce,
          createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
        }
      : null;
  } catch {
    return null;
  }
}

async function readBotRuntimeLockLeaseAt(lockPath: string, nonce: string): Promise<number> {
  try {
    return (await stat(join(lockPath, `lease-${nonce}`))).mtimeMs;
  } catch {
    return 0;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

async function acquireBotRuntimeLock(
  namespace: string,
  lockKey: string,
  botId: string,
): Promise<BotRuntimeLock | null> {
  const lockPath = getBotRuntimeLockPath(namespace, lockKey);
  const owner: BotRuntimeLockOwner = {
    pid: process.pid,
    botId,
    nonce: randomBytes(8).toString("hex"),
    createdAt: Date.now(),
  };
  const leasePath = join(lockPath, `lease-${owner.nonce}`);
  await mkdir(dirname(lockPath), {
    recursive: true,
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pendingLockPath = `${lockPath}.${owner.nonce}.pending`;
    try {
      // Bugfix: 锁目录和 owner 文件必须作为一个完整状态对外可见。
      // 先在唯一临时目录写完 owner，再原子 rename，避免竞争者把尚未初始化完成的锁误判为 stale。
      await mkdir(pendingLockPath);
      await writeFile(join(pendingLockPath, "owner.json"), `${JSON.stringify(owner)}\n`);
      await writeFile(join(pendingLockPath, `lease-${owner.nonce}`), "");
      try {
        await rename(pendingLockPath, lockPath);
      } catch (error) {
        // Bugfix：Windows 将临时锁目录 rename 到已存在锁目录时返回 EPERM；这里只把 rename 冲突当作锁竞争，
        // 避免把 mkdir/writeFile 的权限错误误判为可接管锁。
        if (!isBotRuntimeLockConflictError(error)) {
          throw error;
        }
        // EPERM 也可能只是目录权限错误；只有正式锁路径确实存在时，才进入冲突接管分支。
        if (!(await stat(lockPath).catch(() => undefined))) {
          throw error;
        }
        const currentOwner = await readBotRuntimeLockOwner(lockPath);
        if (currentOwner) {
          const leaseAt = await readBotRuntimeLockLeaseAt(
            lockPath,
            currentOwner.nonce,
          );
          const leaseAge = Date.now() - leaseAt;
          if (
            isProcessAlive(currentOwner.pid) &&
            leaseAt > 0 &&
            leaseAge < BOT_RUNTIME_LOCK_LEASE_MS
          ) {
            return null;
          }
        }
        // Bugfix：陈旧目录可能短暂被 Windows 文件句柄占用；有限重试后再放弃，避免静默残留。
        await removeBotRuntimeLockPath(lockPath);
        continue;
      }
      let heartbeatWriting = false;
      const heartbeat = setInterval(() => {
        if (heartbeatWriting) return;
        heartbeatWriting = true;
        const now = new Date();
        void utimes(leasePath, now, now)
          .catch(() => undefined)
          .finally(() => {
            heartbeatWriting = false;
          });
      }, BOT_RUNTIME_LOCK_HEARTBEAT_MS);
      heartbeat.unref();
      return {
        nonce: owner.nonce,
        async release() {
          clearInterval(heartbeat);
          const currentOwner = await readBotRuntimeLockOwner(lockPath);
          if (
            currentOwner?.pid === owner.pid &&
            currentOwner.botId === owner.botId &&
            currentOwner.nonce === owner.nonce
          ) {
            await removeBotRuntimeLockPath(lockPath);
          }
        },
      };
    } finally {
      await removeBotRuntimeLockPath(pendingLockPath);
    }
  }
  return null;
}

export async function acquireTelegramPollingLock(
  token: string,
  botId: string,
): Promise<BotRuntimeLock | null> {
  return acquireBotRuntimeLock("telegram-polling", token, botId);
}

export async function acquireWeixinPollingLock(
  token: string,
  botId: string,
): Promise<BotRuntimeLock | null> {
  return acquireBotRuntimeLock("weixin-polling", token, botId);
}

export function acquireFeishuWebSocketLock(
  bot: Pick<BotConfig, "id" | "provider" | "feishuAppId">,
): Promise<BotRuntimeLock | null> {
  return acquireBotRuntimeLock(`${bot.provider}-websocket`, bot.feishuAppId?.trim() ?? "", bot.id);
}

export function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => finish();
    const timeout = setTimeout(finish, ms);
    // Bugfix: runtime 会长期复用同一个 signal；每次等待结束都必须移除监听器，避免重试时持续累积。
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

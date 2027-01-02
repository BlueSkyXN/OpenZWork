import type { FSWatcher } from "node:fs";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import {
  createBotBindingBridge,
  routeBotBinding,
  type BotBindingBridge,
} from "../src/bot-bind-routing/index.js";
import type { BindingPort } from "../src/bot-bind-routing/contract.js";
import { createBotProjectRuntime } from "../src/bot-project-runtime/index.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotConfig, BotProvider } from "@zcode/shared";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "@zcode/shared";
import { withFileLock } from "@zcode/shared/node";
import { ChannelClient, ChannelServer, createQueuePair, ProxyChannel } from "@zcode/rpc";
import { IBotsService } from "../src/bots/bots.js";
import { createBotsService } from "../src/bots/botsService.js";
import { BOTS_CONFIG_FILE, BOTS_STATE_FILE, createDefaultBotCommands } from "../src/bots/config.js";
import { createFeishuChannelRuntime } from "../src/bots/feishuChannelRuntime.js";
import { getBotConversationKey } from "../src/bots/groupSessions.js";
import { BotsRepo } from "../src/bots/repo.js";
import { createTelegramChannelRuntime } from "../src/bots/telegramChannelRuntime.js";
import { createWeixinChannelRuntime } from "../src/bots/weixinChannelRuntime.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";
import { createBotTopicAdmission } from "../src/zcode-agent/botTopicAdmission.js";

// OW-P112：只在指定目标文件的真实原子替换前暂停一次，临时文件及锁操作仍走正式实现。
const replacement = vi.hoisted(() => ({
  before: undefined as ((to: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async rename(from: string, to: string) {
      if (replacement.before && String(from).endsWith(".tmp")) await replacement.before(String(to));
      return actual.rename(from, to);
    },
  };
});

// OW-P106：各 Host 共用临时文件和真实账号锁，只替换渠道传输，按实际请求和关闭事件计数。
type SocketOptions = { domain: string; onReconnecting?(): void; onReconnected?(): void };
const connections = vi.hoisted(
  () => [] as { provider: string; closed: boolean; closing?: boolean; options?: SocketOptions }[],
);
const incoming = vi.hoisted(() => new Map<string, (data: unknown) => void | Promise<void>>());
// OW-P110：只在恢复周期测试里模拟丢失目录通知，其他用例继续走真实文件监听。
const watcher = vi.hoisted(() => ({
  missed: false,
  count: 0,
  ready: undefined as Set<FSWatcher> | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...fs,
    watch: (...args: unknown[]) => {
      if (!watcher.missed) {
        const subscription = Reflect.apply(fs.watch, fs, args) as FSWatcher;
        const ready = watcher.ready;
        if (ready) {
          subscription.on("change", (_event, name) => {
            if (name === ".ow-watch-ready") ready.add(subscription);
          });
        }
        return subscription;
      }
      watcher.count++;
      return Object.assign(new EventEmitter(), { close() {} });
    },
  };
});
vi.mock("@larksuiteoapi/node-sdk", () => ({
  Domain: { Feishu: "feishu", Lark: "lark" },
  LoggerLevel: { info: 1 },
  EventDispatcher: class {
    register(handlers: Record<string, (data: unknown) => Promise<void>>) {
      incoming.set("socket", handlers["im.message.receive_v1"]!);
    }
  },
  WSClient: class {
    closed = false;
    closing = false;
    provider: string;
    constructor(readonly options: SocketOptions) {
      this.provider = options.domain;
    }
    get isConnecting() {
      return this.closed;
    }
    wsConfig = { getWSInstance: () => ({ readyState: this.closed ? 3 : this.closing ? 2 : 1 }) };
    async start() {
      connections.push(this);
    }
    close() {
      this.closed = true;
    }
  },
}));

const channels = ["telegram", "weixin", "feishu", "lark"] as const;
const hosts: ReturnType<typeof createBotsService>[] = [];
const methods: string[] = [];
let root: string;
let repo: BotsRepo;

function bot(provider: BotProvider): BotConfig {
  const socket = provider === "feishu" || provider === "lark";
  return {
    id: provider,
    name: provider,
    provider,
    enabled: true,
    providerUserId: "user-" + provider,
    credentialRef: "ref-" + provider,
    feishuAppId: socket ? "cli_0123456789abcdef" : undefined,
    allowedWorkspaces: ["*"],
    allowedCommands: createDefaultBotCommands(),
    currentOptions: {},
    replyMode: socket ? "streaming_card" : "assistant_changes",
  };
}

function host(
  runStartupBackgroundTasks = true,
  bindingBridge?: BotBindingBridge,
  storage = new BotsRepo(),
  getTaskSnapshot = async () => null,
  overrides: Partial<
    Pick<
      Parameters<typeof createBotsService>[0],
      "zcodeTaskService" | "remoteWorkspaceService" | "broadcastService"
    >
  > = {},
) {
  const service = createBotsService({
    bindingBridge,
    repo: storage,
    runStartupBackgroundTasks,
    credentialService: {
      load: async (key) => key,
      save: vi.fn(),
      delete: vi.fn(),
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
    },
    projectService: {
      readProjects: vi.fn(async () => []),
      readTree: vi.fn(),
      prepareSession: vi.fn(),
    },
    modelSelectionService: { getView: vi.fn() },
    zcodeTaskService: {
      getTaskSnapshot,
      onDynamicTaskEvent: () => () => ({ dispose() {} }),
    } as unknown as IZCodeTaskService,
    ...overrides,
  });
  hosts.push(service);
  return service;
}
type Host = ReturnType<typeof host>;

// 使用实际 MessageChannel，适配 Electron 的 MessageEvent 包装。Main 只可见配对元数据。
function bindingChannel() {
  const adapt = (port: MessagePort): BindingPort => ({
    on: (_event, listener) => port.on("message", (data) => listener({ data })),
    once: (_event, listener) => port.once("close", listener),
    start: () => port.start(),
    close: () => port.close(),
    postMessage: (data) => port.postMessage(data),
  });
  const pair = new MessageChannel();
  return { port1: adapt(pair.port1), port2: adapt(pair.port2) };
}

function windows() {
  type Endpoint = { pid: number; postMessage(message: unknown, ports?: BindingPort[]): void };
  const table = new Map<number, Endpoint>();
  let bystander = 0;
  table.set(0, {
    pid: process.pid + 2,
    postMessage() {
      bystander++;
    },
  });
  const pair = (pid: number) => {
    const endpoint: Endpoint = {
      pid,
      postMessage(message, ports) {
        bridge.receive(message, ports?.[0]);
      },
    };
    const bridge = createBotBindingBridge((message) => {
      expect(Object.keys(message).sort()).toEqual(["pid", "requestId", "type"]);
      routeBotBinding(message, endpoint, table, bindingChannel);
    });
    table.set(pid, endpoint);
    return { bridge, endpoint };
  };
  const owner = pair(process.pid);
  const requester = pair(process.pid + 1);
  return { owner, requester, table, bystander: () => bystander };
}

// OW-P112：真实账号锁、两个独立服务和真实配置提交，只替换聊天传输。
it.each(["feishu", "lark", "telegram"] as const)(
  "%s 在等待窗口申请，接收窗口可以确认",
  async (provider) => {
    const target = { ...bot(provider), providerUserId: undefined };
    await repo.writeConfig({ version: 3, bots: [target] });
    const w = windows();
    const owner = host(true, w.owner.bridge);
    await wait(() => expect(active(provider)).toHaveLength(1));
    if (provider === "telegram") {
      // 提前写入的 polling 状态不算就绪。
      await expect(owner.createBindCode({ botId: provider })).rejects.toThrow(
        "bot-binding-unavailable",
      );
      await incoming.get("telegram")!({ ok: true, result: [] });
      await wait(() => expect(methods.filter((m) => m === "getUpdates")).toHaveLength(2));
    } else {
      await wait(async () =>
        expect((await status(owner, provider)).messageId).toBe(
          "bots.runtime.feishuWebSocketRunning",
        ),
      );
    }
    const requester = host(true, w.requester.bridge);
    await wait(async () => expect((await status(requester, provider)).message).toMatch(/another/));
    const source = w.requester.bridge.attach(requester);
    const ownerCode = await owner.createBindCode({ botId: provider });
    const result = await source.service.createBindCode({ botId: provider });
    expect(result.code !== ownerCode.code).toBe(true);
    expect(w.bystander()).toBe(0);
    await expect(requester.createBindCode({ botId: provider })).rejects.toThrow(
      "bot-binding-unavailable",
    );
    await requester.handleInboundMessage({
      botId: provider,
      actor: { botId: provider, provider, providerUserId: "synthetic", chatType: "private" },
      text: "/bind " + result.code,
    });
    expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(false);
    await owner.handleInboundMessage({
      botId: provider,
      actor: { botId: provider, provider, providerUserId: "synthetic", chatType: "private" },
      text: "/bind " + result.code,
    });
    expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(true);
    source.dispose();
  },
);

it("OW-P112：仅申请连接能核验已显示的码，原范围恢复后旧申请仍然作废", async () => {
  const target = { ...bot("feishu"), providerUserId: undefined, allowedWorkspaces: ["one", "two"] };
  const save = async (next: BotConfig) => repo.writeConfig({ version: 3, bots: [next] });
  await save(target);
  const w = windows();
  const owner = host(true, w.owner.bridge);
  await wait(async () =>
    expect((await status(owner, target.id)).messageId).toBe("bots.runtime.feishuWebSocketRunning"),
  );
  const requester = host(true, w.requester.bridge);
  const source = w.requester.bridge.attach(requester);
  const peer = w.requester.bridge.attach(requester);
  const requestId = crypto.randomUUID();
  const check = async () => (await source.service.getStatus(requestId)).bindingCurrent;
  try {
    const original = await source.service.createBindCode({ botId: target.id, requestId });
    expect(Object.keys(original).sort()).toEqual(["code", "expiresAt"]);
    const base = await requester.getStatus();
    const scoped = await source.service.getStatus(requestId);
    expect(
      Object.keys(scoped)
        .filter((k) => !(k in base))
        .sort(),
    ).toEqual(["bindingCurrent", "bindingWatch"]);
    expect(scoped.bindingCurrent).toBe(true);
    expect((await peer.service.getStatus(requestId)).bindingCurrent).toBe(false);
    await save({ ...target, name: "renamed", allowedWorkspaces: ["two", "one"] });
    await source.service.createBindCode({ botId: target.id, requestId: crypto.randomUUID() });
    expect(await check()).toBe(true);
    await save({ ...target, allowedWorkspaces: ["two"] });
    await save(target);
    expect(await check()).toBe(false);
    const receive = (code: string) =>
      owner.handleInboundMessage({
        botId: target.id,
        actor: {
          botId: target.id,
          provider: target.provider,
          providerUserId: "synthetic",
          chatType: "private",
        },
        text: "/bind " + code,
      });
    await receive(original.code);
    expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(false);
    const replacement = crypto.randomUUID();
    const fresh = await source.service.createBindCode({ botId: target.id, requestId: replacement });
    expect((await source.service.getStatus(replacement)).bindingCurrent).toBe(true);
    await receive(fresh.code);
    expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(true);
    expect((await source.service.getStatus(replacement)).bindingCurrent).toBe(false);
  } finally {
    source.dispose();
    peer.dispose();
  }
});

it("OW-P112：Lark 申请窗口接管同一账号后只展示并接受新签发的码", async () => {
  const target = { ...bot("lark"), providerUserId: undefined };
  await repo.writeConfig({ version: 3, bots: [target] });
  const w = windows();
  const owner = host(true, w.owner.bridge);
  const ready = async (service: Host) =>
    expect((await status(service, target.id)).messageId).toBe(
      "bots.runtime.feishuWebSocketRunning",
    );
  await wait(() => ready(owner));
  const next = host(true, w.requester.bridge);
  const a = w.requester.bridge.attach(next);
  const b = w.requester.bridge.attach(next);
  const request = async () => {
    const requestId = crypto.randomUUID();
    const result = await a.service.createBindCode({ botId: target.id, requestId });
    return { requestId, result };
  };
  const current = async (id: string) => (await a.service.getStatus(id)).bindingCurrent;
  const receive = async (code: string) => {
    await next.handleInboundMessage({
      botId: target.id,
      actor: {
        botId: target.id,
        provider: target.provider,
        providerUserId: "synthetic",
        chatType: "private",
      },
      text: "/bind " + code,
    });
    return Boolean((await repo.readConfig()).bots[0]?.providerUserId);
  };
  try {
    await wait(async () => expect((await status(next, target.id)).message).toMatch(/another/));
    const old = await request();
    expect(await current(old.requestId)).toBe(true);
    await owner.disposeAllAndWait();
    // 等待原有账号锁竞争周期，两个合成 Host 共享进程号，必须按锁代次识别接管。
    await vi.waitFor(() => ready(next), { interval: 50, timeout: 15000 });
    expect(old.result.expiresAt > Date.now()).toBe(true);
    const stale = await current(old.requestId);
    const first = await request();
    const second = await request();
    expect(await current(first.requestId)).toBe(true);
    expect(await current(second.requestId)).toBe(true);
    expect((await b.service.getStatus(first.requestId)).bindingCurrent).toBe(false);
    expect(await receive(old.result.code)).toBe(false);
    expect(await receive(first.result.code)).toBe(true);
    expect(await current(second.requestId)).toBe(false);
    expect(stale).toBe(false);
  } finally {
    a.dispose();
    b.dispose();
  }
}, 20000);

it.each(["feishu", "telegram"] as const)(
  "OW-P112：%s 持有方关闭后未过期的申请也失效",
  async (provider) => {
    const target = { ...bot(provider), providerUserId: undefined };
    await repo.writeConfig({ version: 3, bots: [target] });
    const w = windows();
    const owner = host(true, w.owner.bridge);
    await wait(() => expect(active(provider)).toHaveLength(1));
    if (provider === "telegram") {
      await incoming.get("telegram")!({ ok: true, result: [] });
      await wait(() => expect(methods.filter((m) => m === "getUpdates")).toHaveLength(2));
    } else
      await wait(async () =>
        expect((await status(owner, target.id)).messageId).toBe(
          "bots.runtime.feishuWebSocketRunning",
        ),
      );
    const source = w.requester.bridge.attach(host(false, w.requester.bridge));
    try {
      const requestId = crypto.randomUUID();
      const issued = await source.service.createBindCode({ botId: target.id, requestId });
      expect((await source.service.getStatus(requestId)).bindingCurrent).toBe(true);
      await owner.disposeAllAndWait();
      expect(issued.expiresAt > Date.now()).toBe(true);
      expect((await source.service.getStatus(requestId)).bindingCurrent).toBe(false);
    } finally {
      source.dispose();
    }
  },
);

it("OW-P112：等待窗口续签不撤销持有方旧码，一次绑定后本批次都不能重用", async () => {
  const target = { ...bot("feishu"), providerUserId: undefined };
  await repo.writeConfig({ version: 3, bots: [target] });
  const w = windows();
  const owner = host(true, w.owner.bridge);
  await wait(async () =>
    expect((await status(owner, target.id)).messageId).toBe("bots.runtime.feishuWebSocketRunning"),
  );
  const requester = host(true, w.requester.bridge);
  const source = w.requester.bridge.attach(requester);
  const old = await owner.createBindCode({ botId: target.id });
  const fresh = await source.service.createBindCode({ botId: target.id });
  const receive = (code: string, user: string) =>
    owner.handleInboundMessage({
      botId: target.id,
      actor: { botId: target.id, provider: "feishu", providerUserId: user, chatType: "private" },
      text: "/bind " + code,
    });
  await receive(old.code, "first");
  await receive(fresh.code, "second");
  expect((await repo.readConfig()).bots[0]?.providerUserId === "first").toBe(true);
  source.dispose();
});

it("OW-P112：飞书重连期间拒绝签发，接管后只有新持有方能签发和确认", async () => {
  const target = { ...bot("lark"), providerUserId: undefined };
  await repo.writeConfig({ version: 3, bots: [target] });
  const w = windows();
  const owner = host(true, w.owner.bridge);
  await wait(async () =>
    expect((await status(owner, target.id)).messageId).toBe("bots.runtime.feishuWebSocketRunning"),
  );
  const requester = host(true, w.requester.bridge);
  const source = w.requester.bridge.attach(requester);
  await wait(async () => expect((await status(requester, target.id)).message).toMatch(/another/));
  const ask = () => source.service.createBindCode({ botId: target.id });
  const old = await ask();
  const socket = active("lark")[0]!;
  socket.closed = true;
  await wait(async () =>
    expect((await status(owner, target.id)).messageId).toBe(
      "bots.runtime.feishuWebSocketConnecting",
    ),
  );
  await expect(ask()).rejects.toThrow("bot-binding-unavailable");
  socket.closed = false;
  await wait(async () =>
    expect((await status(owner, target.id)).messageId).toBe("bots.runtime.feishuWebSocketRunning"),
  );
  await owner.disposeAllAndWait();
  await expect(ask()).rejects.toThrow("bot-binding-unavailable");
  const replacement = windows().owner;
  w.table.set(process.pid, replacement.endpoint);
  const next = host(true, replacement.bridge);
  await wait(async () =>
    expect((await status(next, target.id)).messageId).toBe("bots.runtime.feishuWebSocketRunning"),
  );
  const fresh = await ask();
  const receive = (code: string) =>
    next.handleInboundMessage({
      botId: target.id,
      actor: {
        botId: target.id,
        provider: "lark",
        providerUserId: "synthetic",
        chatType: "private",
      },
      text: "/bind " + code,
    });
  await receive(old.code);
  expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(false);
  await receive(fresh.code);
  expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(true);
  source.dispose();
});

it.each(["feishu", "lark"] as const)(
  "OW-P112：%s 快速重连只注销一次，提前、重复和交接后的通知不能误报就绪",
  async (provider) => {
    const target = bot(provider);
    const retire = vi.fn();
    const ready = vi.fn(() => retire);
    const invalidate = vi.fn();
    const status = vi.fn();
    const runtime = createFeishuChannelRuntime({
      credentialService: { load: async (key) => key },
      logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
      statusSink: { getRuntimeStatus: () => undefined, setRuntimeStatus: status },
      ensureBotStorageMigrated: async () => {},
      readConfig: async () => ({ version: 3, bots: [target] }),
      acquireWebSocketLock: async () => ({ nonce: "lease", release: async () => {} }),
      summarizeCallbackPayload: () => "",
      processProviderCallback: vi.fn(),
      onBindingReady: ready,
      onConnectionInvalidated: invalidate,
    });
    try {
      await runtime.refresh();
      await wait(() => expect(ready).toHaveBeenCalledOnce());
      const socket = active(provider)[0]!;
      // OW-P112：同一轮事件里完成断开和恢复，不能靠缩短探测间隔通过。
      socket.closed = true;
      socket.options!.onReconnecting?.();
      socket.options!.onReconnecting?.();
      socket.options!.onReconnected?.();
      expect(retire).toHaveBeenCalledOnce();
      expect(invalidate).toHaveBeenCalledTimes(2);
      expect(ready).toHaveBeenCalledOnce();
      expect(status.mock.lastCall?.[0].messageId).toBe("bots.runtime.feishuWebSocketConnecting");
      socket.closed = false;
      socket.options!.onReconnected?.();
      socket.options!.onReconnected?.();
      expect(ready).toHaveBeenCalledTimes(2);
      expect(status.mock.lastCall?.[0].messageId).toBe("bots.runtime.feishuWebSocketRunning");
      await runtime.stopWebSocket(target.id);
      await runtime.refresh();
      await wait(() => expect(ready).toHaveBeenCalledTimes(3));
      status.mockClear();
      socket.options!.onReconnecting?.();
      socket.options!.onReconnected?.();
      expect(status).not.toHaveBeenCalled();
      expect(invalidate).toHaveBeenCalledTimes(3);
      expect(ready).toHaveBeenCalledTimes(3);
      expect(retire).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
    expect(retire).toHaveBeenCalledTimes(3);
  },
);

it.each(["断开再恢复", "签发前关闭", "激活前关闭"] as const)(
  "OW-P112：跨窗口申请遇到%s，不能沿用旧连接的就绪状态",
  async (phase) => {
    const target = { ...bot("lark"), providerUserId: undefined };
    await repo.writeConfig({ version: 3, bots: [target] });
    const w = windows();
    const owner = host(true, w.owner.bridge, repo);
    await wait(async () =>
      expect((await status(owner, target.id)).messageId).toBe(
        "bots.runtime.feishuWebSocketRunning",
      ),
    );
    const source = w.requester.bridge.attach(host(true, w.requester.bridge));
    const ask = () => source.service.createBindCode({ botId: target.id });
    const socket = active(target.provider)[0]!;
    const prepare = repo.prepareBindCode.bind(repo);
    let reads = 0;
    // 只数持有方的复核。第二次是在申请方确认之后、持有方锁内激活之前。
    vi.spyOn(repo, "prepareBindCode").mockImplementation(async (...args) => {
      const grant = await prepare(...args);
      if (++reads === (phase === "激活前关闭" ? 2 : 1)) {
        if (phase === "断开再恢复") {
          socket.closed = true;
          socket.options!.onReconnecting?.();
          socket.closed = false;
          socket.options!.onReconnected?.();
        } else socket.closing = true;
      }
      return grant;
    });
    try {
      const outcome = await ask().then(
        () => "issued",
        (error: Error) => error.message,
      );
      expect(outcome).toBe("bot-binding-unavailable");
      expect(reads).toBe(phase === "激活前关闭" ? 2 : 1);
      if (socket.closing) {
        await wait(async () =>
          expect((await status(owner, target.id)).messageId).toBe(
            "bots.runtime.feishuWebSocketConnecting",
          ),
        );
        socket.closing = false;
        socket.options!.onReconnected?.();
      }
      expect(await ask().then(() => true)).toBe(true);
      expect(active(target.provider)).toEqual([socket]);
    } finally {
      source.dispose();
    }
  },
);

it.each([2, 3, 4])(
  "OW-P112：第 %i 次授权读取后撤销再恢复仍拒绝迟到回包，重新申请保留范围限制",
  async (stage) => {
    const target = {
      ...bot("feishu"),
      providerUserId: undefined,
      allowedWorkspaces: ["one", "two"],
    };
    await repo.writeConfig({ version: 3, bots: [target] });
    const w = windows();
    const owner = host(true, w.owner.bridge);
    await wait(async () =>
      expect((await status(owner, target.id)).messageId).toBe(
        "bots.runtime.feishuWebSocketRunning",
      ),
    );
    const source = w.requester.bridge.attach(host(true, w.requester.bridge));
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const original = BotsRepo.prototype.prepareBindCode;
    let calls = 0;
    const spy = vi.spyOn(BotsRepo.prototype, "prepareBindCode").mockImplementation(async function (
      this: BotsRepo,
      ...args
    ) {
      const grant = await original.apply(this, args);
      if (++calls === stage) {
        entered.resolve();
        await gate.promise;
      }
      return grant;
    });
    try {
      const ask = () =>
        source.service.createBindCode({ botId: target.id, allowedWorkspaces: ["one"] });
      const attempt = ask();
      await entered.promise;
      await repo.writeConfig({ version: 3, bots: [{ ...target, allowedWorkspaces: ["two"] }] });
      await repo.writeConfig({ version: 3, bots: [target] });
      gate.resolve();
      const delivered = await attempt.then(
        () => true,
        (error: Error) => error.message,
      );
      expect(delivered).toBe("bot-binding-unavailable");
      await expect(
        source.service.createBindCode({ botId: target.id, allowedWorkspaces: ["*"] }),
      ).rejects.toThrow(/Workspace access/);
      const current = await ask();
      await owner.handleInboundMessage({
        botId: target.id,
        actor: {
          botId: target.id,
          provider: "feishu",
          providerUserId: "synthetic",
          chatType: "private",
        },
        text: "/bind " + current.code,
      });
      expect((await repo.readConfig()).bots[0]?.allowedWorkspaces).toEqual(["one"]);
    } finally {
      gate.resolve();
      spy.mockRestore();
      source.dispose();
    }
  },
);

it("OW-P112：即使状态仍显示运行，租约过期也不能在本机或其他窗口签发", async () => {
  const target = { ...bot("feishu"), providerUserId: undefined };
  await repo.writeConfig({ version: 3, bots: [target] });
  const w = windows();
  const owner = host(true, w.owner.bridge);
  await wait(async () =>
    expect((await status(owner, target.id)).messageId).toBe("bots.runtime.feishuWebSocketRunning"),
  );
  const source = w.requester.bridge.attach(host(true, w.requester.bridge));
  const date = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 40000);
  try {
    await expect(owner.createBindCode({ botId: target.id })).rejects.toThrow(
      "bot-binding-unavailable",
    );
    await expect(source.service.createBindCode({ botId: target.id })).rejects.toThrow(
      "bot-binding-unavailable",
    );
  } finally {
    date.mockRestore();
    source.dispose();
  }
});

it("OW-P112：收到候选结果后取消，迟到的核对不能让签发生效", async () => {
  const w = windows();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  const revoked = Promise.withResolvers<void>();
  const accept = vi.fn(async () => true);
  const unused = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  w.owner.bridge.mount({
    create: unused,
    issue: async () => ({
      result: { code: crypto.randomUUID(), expiresAt: Date.now() + 30000 },
      accept,
      revoke: () => revoked.resolve(),
    }),
  });
  const link = w.requester.bridge;
  link.mount({
    issue: unused,
    create: (_input, signal) =>
      link.request(
        process.pid,
        { botId: "mock", ttlMs: 30000, nonce: "lease", proof: "proof", allowedWorkspaces: ["one"] },
        signal,
        async () => {
          entered.resolve();
          return gate.promise;
        },
      ),
  });
  const source = link.attach({});
  const attempt = source.service.createBindCode({ requestId: "own" }).then(
    () => true,
    () => false,
  );
  await entered.promise;
  await source.service.cancelBindCodeRequest("own");
  gate.resolve(true);
  expect(await attempt).toBe(false);
  await revoked.promise;
  expect(accept).not.toHaveBeenCalled();
  source.dispose();
});

it("OW-P112：Main 只为当前表内的申请和持有窗口配对", () => {
  const w = windows();
  const open = vi.fn(bindingChannel);
  const request = { type: "bot-bind-open", pid: process.pid, requestId: "route" };
  const reply = vi.spyOn(w.requester.endpoint, "postMessage");
  w.table.delete(w.owner.endpoint.pid);
  routeBotBinding(request, w.requester.endpoint, w.table, open);
  expect(reply).toHaveBeenCalledExactlyOnceWith({ type: "bot-bind-port", requestId: "route" });
  w.table.set(w.owner.endpoint.pid, w.owner.endpoint);
  w.table.delete(w.requester.endpoint.pid);
  routeBotBinding(request, w.requester.endpoint, w.table, open);
  expect(reply).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
  expect(w.bystander()).toBe(0);
});

it.each(["timeout", "cancel", "dispose"] as const)(
  "OW-P112：%s 后迟到的定向端口立即关闭",
  async (reason) => {
    vi.useFakeTimers();
    try {
      const delayed = Promise.withResolvers<Parameters<typeof routeBotBinding>[0]>();
      const link = createBotBindingBridge((request) => delayed.resolve(request));
      const issue = vi.fn();
      link.mount({
        issue,
        create: (_input, signal) =>
          link.request(
            1,
            {
              botId: "mock",
              ttlMs: 30000,
              nonce: "lease",
              proof: "proof",
              allowedWorkspaces: ["one"],
            },
            signal,
            async () => true,
          ),
      });
      const a = link.attach({}),
        b = link.attach({});
      const promise = a.service.createBindCode({ requestId: "own" });
      const failed = expect(promise).rejects.toThrow("bot-binding-unavailable");
      const open = (await delayed.promise) as { requestId: string };
      await b.service.cancelBindCodeRequest("own");
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(8001);
      else if (reason === "cancel") await a.service.cancelBindCodeRequest("own");
      else a.dispose();
      await failed;
      const late = bindingChannel();
      const closed = vi.spyOn(late.port1, "close");
      link.receive({ type: "bot-bind-port", requestId: open.requestId }, late.port1);
      expect(closed).toHaveBeenCalledOnce();
      expect(issue).not.toHaveBeenCalled();
      late.port2.close();
      a.dispose();
      b.dispose();
    } finally {
      vi.useRealTimers();
    }
  },
);
async function status(service: Host, id: string) {
  return (await service.getStatus()).botRuntime.find((item) => item.botId === id)!;
}
async function enable(service: Host, id: string, enabled: boolean) {
  const previous = (await service.getConfig()).bots.find((item) => item.id === id)!;
  return service.saveBot({ previous, bot: { ...previous, enabled } });
}
function active(provider: string) {
  return connections.filter((item) => item.provider === provider && !item.closed);
}
const wait = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { interval: 15, timeout: 3000 });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bot-runtime-"));
  setDataBaseDir(root);
  repo = new BotsRepo();
  connections.length = methods.length = 0;
  incoming.clear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = new URL(url).pathname.split("/").at(-1)!;
    methods.push(method);
    if (method !== "getUpdates" && method !== "getupdates") return Response.json({ ok: true });
    const entry = { provider: method === "getUpdates" ? "telegram" : "weixin", closed: false };
    connections.push(entry);
    return new Promise<Response>((resolve, reject) => {
      incoming.set(entry.provider, (data) => resolve(Response.json(data)));
      const stop = () => {
        entry.closed = true;
        reject(new Error("aborted"));
      };
      if (init.signal?.aborted) stop();
      else init.signal!.addEventListener("abort", stop, { once: true });
    });
  });
});
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((service) => service.disposeAllAndWait()));
  watcher.missed = false;
  watcher.ready = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setDataBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

it.each(channels)(
  "%s 在其他窗口停用后关闭接收并退出等待，重开和重启均只连一次",
  async (provider) => {
    const ready = new Set<FSWatcher>();
    watcher.ready = ready;
    const other = provider === "telegram" ? "feishu" : "telegram";
    const target = bot(provider);
    await repo.writeConfig({ version: 3, bots: [target, bot(other)] });
    const task = {
      botId: provider,
      workspacePath: "/fixture",
      mode: "task" as const,
      activeTaskId: "existing",
      privateBindingId: "initial",
      updatedAt: 1,
      ...(provider === "telegram" ? { telegramOffset: 71 } : {}),
      ...(provider === "weixin"
        ? { weixinGetUpdatesBuf: "cursor", privateRecipientId: "recipient", weixinActivatedAt: 1 }
        : {}),
    };
    await repo.updateContext(provider, () => task);
    const owner = host();
    await wait(() => {
      expect(active(provider)).toHaveLength(1);
      expect(active(other)).toHaveLength(1);
    });
    const original = active(provider)[0]!;
    const untouched = active(other)[0]!;
    const writer = host();
    const standby = host();
    for (const service of [writer, standby]) {
      await wait(async () =>
        expect((await status(service, provider)).message).toContain("another"),
      );
    }
    // OW-P106：新目录的监听可能晚于连接就绪。先验证三个 Host 都能收到真实通知，
    // 再计时检查配置变化；漏通知时的恢复路径由 OW-P110 单独覆盖。
    await wait(async () => {
      if (ready.size < 3) await writeFile(join(getAppConfigDir(), ".ow-watch-ready"), "ready");
      expect(ready.size).toBe(3);
    });
    await enable(writer, provider, false);
    await wait(() => expect(original.closed).toBe(true));
    for (const service of [owner, writer, standby]) {
      await wait(async () => expect((await status(service, provider)).status).toBe("disabled"));
    }
    expect(active(provider)).toHaveLength(0);
    expect(active(other)[0]).toBe(untouched);
    const control = host(false);
    const menuWrites = methods.filter((method) => method === "setMyCommands").length;
    await enable(control, provider, true);
    await wait(async () => {
      const states = await Promise.all(
        [owner, writer, standby].map((service) => status(service, provider)),
      );
      expect(states.filter((item) => item.message?.includes("another"))).toHaveLength(2);
      expect(states.filter((item) => ["connected", "polling"].includes(item.status))).toHaveLength(
        1,
      );
      expect(active(provider)).toHaveLength(1);
    });
    expect(connections.filter((item) => item.provider === provider)).toHaveLength(2);
    expect(active(other)[0]).toBe(untouched);
    expect(connections.filter((item) => item.provider === other)).toHaveLength(1);
    if (other === "telegram") {
      expect(methods.filter((method) => method === "setMyCommands")).toHaveLength(menuWrites);
    }
    await Promise.all([owner, writer, standby].map((service) => service.disposeAllAndWait()));
    expect(connections.every((item) => item.closed)).toBe(true);
    const restart = host();
    await wait(() => expect(active(provider)).toHaveLength(1));
    expect(
      (await restart.getConfig()).bots.find((item) => item.id === provider)?.providerUserId,
    ).toBe(target.providerUserId);
    expect((await repo.readState()).bots[provider]).toMatchObject({
      ...task,
      privateBindingId: expect.any(String),
      updatedAt: expect.any(Number),
    });
    expect(connections.filter((item) => item.provider === provider)).toHaveLength(3);
  },
);

it.each(channels)("%s 漏掉配置通知时恢复周期替换旧代次，首条新消息仍可处理", async (provider) => {
  watcher.missed = true;
  watcher.count = 0;
  const target = bot(provider);
  if (provider === "telegram") target.providerUserId = "17";
  const other = provider === "telegram" ? "weixin" : "telegram";
  await repo.writeConfig({ version: 3, bots: [target, bot(other)] });
  await repo.updateContext(provider, () => ({
    botId: provider,
    hostId: "local",
    workspacePath: "/fixture",
    mode: "task",
    activeTaskId: "existing",
    updatedAt: 1,
    ...(provider === "weixin" ? { weixinActivatedAt: 1, privateRecipientId: "member" } : {}),
  }));
  const intervals = vi.spyOn(globalThis, "setInterval");
  const owner = host(),
    writer = host(false);
  const tick = intervals.mock.calls.find(([, ms]) => ms === 10_000)?.[0];
  if (typeof tick !== "function") throw new Error("missing recovery timer");
  await wait(() => {
    expect(active(provider)).toHaveLength(1);
    expect(active(other)).toHaveLength(1);
  });
  expect(watcher.count).toBeGreaterThan(0);
  const old = active(provider)[0]!,
    unchanged = active(other)[0]!;
  const socket = provider === "feishu" || provider === "lark";
  const original = incoming.get(socket ? "socket" : provider)!;
  await enable(writer, provider, false);
  await enable(writer, provider, true);
  expect(
    (await repo.readConfig()).bots.find((item) => item.id === provider)?.inboundGeneration,
  ).toBeTruthy();
  expect(old.closed).toBe(false);
  tick();
  await wait(() => {
    expect(old.closed).toBe(true);
    expect(active(provider)).toHaveLength(1);
  });
  const next = incoming.get(socket ? "socket" : provider)!;
  expect(next).not.toBe(original);
  const handle = owner.handleInboundMessage.bind(owner);
  const replies: string[] = [];
  const inbound = vi.spyOn(owner, "handleInboundMessage").mockImplementation(async (input) => {
    for (const reply of await handle(input)) replies.push(reply.text ?? "");
    return [];
  });
  const data =
    provider === "telegram"
      ? {
          ok: true,
          result: [
            {
              update_id: 1,
              message: {
                message_id: 7,
                text: "/help",
                from: { id: 17 },
                chat: { id: 17, type: "private" },
              },
            },
          ],
        }
      : provider === "weixin"
        ? {
            ret: 0,
            get_updates_buf: "after",
            msgs: [
              {
                message_id: 7,
                from_user_id: "member",
                context_token: "fixture",
                message_type: 1,
                item_list: [{ type: 1, text_item: { text: "/help" } }],
              },
            ],
          }
        : {
            event: {
              sender: { sender_type: "user", sender_id: { open_id: target.providerUserId } },
              message: {
                message_id: "fresh",
                message_type: "text",
                chat_type: "p2p",
                content: JSON.stringify({ text: "/help" }),
              },
            },
          };
  if (socket) await original(data);
  expect(inbound).not.toHaveBeenCalled();
  await next(data);
  await wait(() => expect(replies).toEqual([expect.stringContaining("机器人命令")]));
  expect(inbound).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ botId: provider, text: "/help" }),
  );
  if (!socket) await wait(() => expect(incoming.get(provider)).not.toBe(next));
  const latest = incoming.get(socket ? "socket" : provider);
  const menus = methods.filter((m) => m === "setMyCommands").length;
  tick();
  await owner.getStatus();
  expect(incoming.get(socket ? "socket" : provider)).toBe(latest);
  expect(active(other)).toEqual([unchanged]);
  expect(connections.filter((c) => c.provider === other)).toHaveLength(1);
  expect(methods.filter((m) => m === "setMyCommands")).toHaveLength(menus);
});

it("同渠道其他账号保持原轮询和菜单，已停用的账号不启动", async () => {
  const target = bot("telegram");
  const other = { ...target, id: "other", providerUserId: "other", credentialRef: "ref-other" };
  const off = { ...other, id: "off", enabled: false, credentialRef: "ref-off" };
  await repo.writeConfig({ version: 3, bots: [target, other, off] });
  const owner = host();
  await wait(() => expect(active("telegram")).toHaveLength(2));
  const control = host(false);
  await enable(control, target.id, false);
  await wait(async () => expect((await status(owner, target.id)).status).toBe("disabled"));
  expect(active("telegram")).toHaveLength(1);
  expect((await status(owner, other.id)).status).toBe("polling");
  expect((await status(owner, off.id)).status).toBe("disabled");
  expect(methods.filter((method) => method === "setMyCommands")).toHaveLength(2);
  expect(methods.filter((method) => method === "deleteMyCommands")).toHaveLength(1);
  const previous = (await owner.getConfig()).bots.find((item) => item.id === other.id)!;
  await owner.saveBot({
    previous,
    bot: { ...previous, allowedCommands: { ...previous.allowedCommands, status: false } },
  });
  await wait(() => expect(methods.filter((method) => method === "setMyCommands")).toHaveLength(3));
  expect(connections).toHaveLength(2);
});

// OW-P106：单独驱动渠道以固定锁和入站的先后次序，刻意不送达文件通知。
function channel(provider: BotProvider, acquire: () => Promise<{ release(): Promise<void> }>) {
  const writeCursor = vi.fn();
  const deps = {
    credentialService: { load: async (key: string) => key },
    statusSink: { getRuntimeStatus: () => undefined, setRuntimeStatus: vi.fn() },
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
    ensureBotStorageMigrated: async () => {},
    readConfig: () => repo.readConfig(),
    processProviderCallback: vi.fn(async () => ({ ok: true, replies: [] })),
    acquirePollingLock: acquire,
  };
  const runtime =
    provider === "telegram"
      ? createTelegramChannelRuntime({
          ...deps,
          telegramProvider: null,
          readTelegramOffset: vi.fn(),
          writeTelegramOffset: writeCursor,
        })
      : provider === "weixin"
        ? createWeixinChannelRuntime({
            ...deps,
            readWeixinGetUpdatesBuf: vi.fn(),
            writeWeixinGetUpdatesBuf: writeCursor,
          })
        : createFeishuChannelRuntime({
            ...deps,
            acquireWebSocketLock: acquire,
            summarizeCallbackPayload: () => "",
          });
  return { runtime, deps, writeCursor };
}

it.each(["migration", "startup-state", "periodic-state", "periodic-config"])(
  "OW-P112：Host 关闭等待 %s 的本机读取，关闭完成后不再初始化文件",
  async (phase) => {
    await repo.writeConfig({ version: 3, bots: [{ ...bot("telegram"), enabled: false }] });
    await repo.readState();
    const readConfig = repo.readConfig.bind(repo);
    const readState = repo.readState.bind(repo);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let periodic = false,
      closing = false,
      closed = false,
      late = 0;
    const hold = async () => {
      entered.resolve();
      await release.promise;
      if (closed) late++;
    };
    let states = 0,
      configs = 0;
    vi.spyOn(repo, "readConfig").mockImplementation(async () => {
      configs++;
      if (
        !closing &&
        ((phase === "migration" && configs === 1) || (phase === "periodic-config" && periodic))
      )
        await hold();
      return readConfig();
    });
    vi.spyOn(repo, "readState").mockImplementation(async () => {
      states++;
      if (
        !closing &&
        ((phase === "startup-state" && states === 2) || (phase === "periodic-state" && periodic))
      )
        await hold();
      return readState();
    });
    const intervals = vi.spyOn(globalThis, "setInterval");
    const owner = host(true, undefined, repo);
    try {
      if (phase.startsWith("periodic")) {
        await wait(() => expect(states >= 2 && configs >= 4).toBe(true));
        const tick = intervals.mock.calls.find(([, ms]) => ms === 10000)?.[0];
        if (typeof tick !== "function") throw new Error("missing recovery timer");
        periodic = true;
        tick();
      }
      await entered.promise;
      closing = true;
      const shutdown = owner.disposeAllAndWait();
      expect(owner.disposeAllAndWait()).toBe(shutdown);
      const done = shutdown.then(() => {
        closed = true;
      });
      // 排在关闭流程的上传清理读取之后，不用猜测真实文件 IO 需要多少毫秒。
      await readState();
      await nextTurn();
      const premature = closed;
      release.resolve();
      await done;
      expect({ premature, late }).toEqual({ premature: false, late: 0 });
    } finally {
      release.resolve();
      await owner.disposeAllAndWait();
      intervals.mockRestore();
    }
  },
);

// OW-P112：配置读可能正在等待文件锁。用明确的读屏障固定顺序，不依赖删除目录是否撞上后台写入。
it.each(channels)(
  "OW-P112：%s 关闭等待已进入存储的刷新，丢弃排队和关闭后的刷新",
  async (provider) => {
    const target = bot(provider);
    await repo.writeConfig({ version: 3, bots: [target] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = repo.readConfig.bind(repo);
    const reads = vi.spyOn(repo, "readConfig").mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return original();
    });
    const acquire = vi.fn(async () => ({ release: async () => {} }));
    const { runtime } = channel(provider, acquire);
    const running = runtime.refresh();
    await entered.promise;
    const pending = runtime.refresh();
    let closed = false;
    const closing = runtime.dispose().then(() => {
      closed = true;
    });
    try {
      await nextTurn();
      expect(closed).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([running, pending, closing]);
    }
    await runtime.refresh();
    expect(reads).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
  },
);

it.each(channels)(
  "OW-P112：%s 关闭时已在交接的账号锁先释放，未就绪连接不再启动",
  async (provider) => {
    const target = bot(provider);
    await repo.writeConfig({ version: 3, bots: [target] });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const release = vi.fn(async () => {});
    const { runtime } = channel(provider, async () => {
      entered.resolve();
      await resume.promise;
      return { release };
    });
    await runtime.refresh();
    await entered.promise;
    const closing = runtime.dispose();
    resume.resolve();
    await closing;
    expect(release).toHaveBeenCalledOnce();
    expect(active(provider)).toHaveLength(0);
  },
);

it.each([
  "normal",
  "saveBot",
  "saveConfig",
  "bind",
  "disable-state",
  "removeBotSecret",
  "deleteBot",
  "resetBotState",
] as const)("OW-P112：%s 本机替换与关闭按提交顺序完成", async (mode) => {
  const target = { ...bot("telegram"), providerUserId: undefined, allowedWorkspaces: ["one"] };
  const expanded = { ...target, allowedWorkspaces: ["one", "two"] };
  await repo.writeConfig({ version: 3, bots: [target] });
  await repo.updateContext(target.id, () => ({
    botId: target.id,
    workspacePath: "/fixture",
    mode: "draft",
    updatedAt: 1,
    privateBindingId: "original",
    activeTaskId: null,
  }));
  const owner = host(false, undefined, repo);
  await owner.getConfig();
  const [left, right] = createQueuePair();
  const client = new ChannelClient(left);
  const server = new ChannelServer(right, "fixture");
  const save = vi.spyOn(owner, "saveBot");
  server.registerChannel(IBotsService.channelName, ProxyChannel.fromService(owner));
  const rpc = ProxyChannel.toService<IBotsService>(client.getChannel(IBotsService.channelName));
  const result = await rpc.createBindCode({ botId: target.id });
  const file = ["normal", "saveBot", "saveConfig", "bind"].includes(mode)
    ? BOTS_CONFIG_FILE
    : BOTS_STATE_FILE;
  const path = join(getAppConfigDir(), file);
  const disk = async () => JSON.parse(await readFile(path, "utf8"));
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let replaced = false;
  replacement.before = async (to) => {
    if (to !== path) return;
    replacement.before = undefined;
    entered.resolve();
    await release.promise;
    replaced = true;
  };
  const run = async () => {
    if (mode === "saveConfig") return owner.saveConfig({ version: 3, bots: [expanded] });
    if (mode === "bind")
      return owner.handleInboundMessage({
        botId: target.id,
        actor: {
          botId: target.id,
          provider: target.provider,
          providerUserId: "synthetic",
          chatType: "private",
        },
        text: "/bind " + result.code,
      });
    if (mode === "disable-state")
      return owner.saveBot({ previous: target, bot: { ...target, enabled: false } });
    if (mode === "removeBotSecret" || mode === "deleteBot" || mode === "resetBotState")
      return owner[mode](target.id);
    return rpc.saveBot({ previous: target, bot: expanded });
  };
  const task = run().then(
    () => true,
    () => false,
  );
  try {
    await Promise.race([
      entered.promise,
      task.then(() => {
        throw new Error("replacement was not reached");
      }),
    ]);
    const before = await disk();
    if (file === BOTS_CONFIG_FILE) expect(before.bots[0].allowedWorkspaces).toEqual(["one"]);
    else expect(Boolean(before.bots[target.id])).toBe(true);
    if (mode === "normal") {
      release.resolve();
      expect(await task).toBe(true);
      expect((await disk()).bots[0].allowedWorkspaces).toEqual(["one", "two"]);
      return;
    }
    client.dispose();
    server.dispose();
    let closed = false;
    const done = owner.disposeAllAndWait().then(() => {
      closed = true;
    });
    await nextTurn();
    const premature = closed;
    release.resolve();
    await done;
    expect.soft({ premature, replaced }).toEqual({ premature: false, replaced: true });
    // RPC 断开后仍由服务端执行最终替换。旧版会先报告关闭，随后才改变磁盘授权。
    if (premature) {
      await task;
      await Promise.allSettled(save.mock.results.map((entry) => entry.value));
    }
    const after = await disk();
    if (mode === "bind") {
      expect(Boolean(after.bots[0].providerUserId)).toBe(true);
      const state = JSON.parse(await readFile(join(getAppConfigDir(), BOTS_STATE_FILE), "utf8"));
      expect(state.bots[target.id].privateBindingId === "original").toBe(false);
    } else if (file === BOTS_CONFIG_FILE)
      expect(after.bots[0].allowedWorkspaces).toEqual(["one", "two"]);
    else if (mode === "disable-state")
      expect(after.bots[target.id].privateBindingId === "original").toBe(false);
    else expect(Boolean(after.bots[target.id])).toBe(false);
  } finally {
    replacement.before = undefined;
    release.resolve();
    await task;
    await Promise.allSettled(save.mock.results.map((entry) => entry.value));
    client.dispose();
    server.dispose();
    await owner.disposeAllAndWait();
  }
});

it.each([false, true])(
  "OW-P112：名称查询期间关闭不等待网络，迟到保存和同账号排队=%s 不重建目录",
  async (queued) => {
    const target = { ...bot("telegram"), providerUserId: undefined, allowedWorkspaces: ["one"] };
    await repo.writeConfig({ version: 3, bots: [target] });
    const owner = host(false, undefined, repo);
    await owner.getConfig();
    const entered = Promise.withResolvers<void>(),
      response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", async () => {
      entered.resolve();
      return response.promise;
    });
    const mutation = vi.spyOn(repo, "withBotMutation");
    const commit = vi.spyOn(repo, "updateConfig");
    const save = (name: string) =>
      owner
        .saveBot({ previous: target, bot: { ...target, name, allowedWorkspaces: ["one", "two"] } })
        .then(
          () => true,
          () => false,
        );
    const pending = [save("")];
    try {
      await entered.promise;
      if (queued) {
        pending.push(save("queue"));
        await wait(() => expect(mutation.mock.calls.length).toBe(2));
      }
      await owner.disposeAllAndWait();
      const folder = getAppConfigDir();
      await rename(folder, join(root, "retired"));
      response.resolve(Response.json({ ok: true, result: { first_name: "mock" } }));
      expect((await Promise.all(pending)).some(Boolean)).toBe(false);
      expect.soft(commit.mock.calls.length).toBe(0);
      await expect(readdir(folder)).rejects.toMatchObject({ code: "ENOENT" });
      // 被撤销的锁请求必须让出队首，新 Host 仍能保存同一个机器人。
      await rename(join(root, "retired"), folder);
      const next = host(false);
      await next.saveBot({ previous: target, bot: { ...target, name: "current" } });
      expect((await repo.readConfig()).bots[0]?.name).toBe("current");
    } finally {
      response.resolve(Response.json({ ok: true }));
      await Promise.all(pending);
    }
  },
);

it("OW-P112：配置预检中关闭会阻止本次提交和后续排队的保存", async () => {
  const target = bot("telegram");
  const config = { version: 3 as const, bots: [target] };
  await repo.writeConfig(config);
  const owner = host(false, undefined, repo);
  await owner.getConfig();
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const read = repo.readState.bind(repo);
  const reads = vi.spyOn(repo, "readState").mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return read();
  });
  const commit = vi.spyOn(repo, "updateConfig");
  const start = () =>
    owner.saveConfig(config).then(
      () => true,
      () => false,
    );
  const first = start();
  await entered.promise;
  const second = start();
  const done = owner.disposeAllAndWait();
  resume.resolve();
  await done;
  expect(await Promise.all([first, second])).toEqual([false, false]);
  expect.soft(reads.mock.calls.length).toBe(1);
  expect(commit.mock.calls.length).toBe(0);
});

it("OW-P112：同账号操作锁由其他工作占用时，关闭不等待尚未取得的锁", async () => {
  const target = bot("telegram");
  await repo.writeConfig({ version: 3, bots: [target] });
  const owner = host(false, undefined, repo);
  await owner.getConfig();
  const acquire = vi.spyOn(repo, "withBotMutation");
  const peer = new BotsRepo();
  let pending: Promise<boolean> | undefined;
  await peer.withBotMutation(target.id, async () => {
    pending = owner.saveBot({ previous: target, bot: { ...target, name: "stale" } }).then(
      () => true,
      () => false,
    );
    await wait(() => expect(acquire.mock.calls.length).toBe(1));
    await owner.disposeAllAndWait();
  });
  expect(await pending).toBe(false);
  expect((await repo.readConfig()).bots[0]?.name).toBe(target.name);
});

it("OW-P112：绑定确认尚未取得配置锁时关闭，不能用旧申请写入身份", async () => {
  const target = { ...bot("telegram"), providerUserId: undefined };
  await repo.writeConfig({ version: 3, bots: [target] });
  const owner = host(false, undefined, repo);
  const issued = await owner.createBindCode({ botId: target.id });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const commit = repo.commitBinding.bind(repo);
  vi.spyOn(repo, "commitBinding").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return commit(...args);
  });
  const pending = owner.handleInboundMessage({
    botId: target.id,
    actor: {
      botId: target.id,
      provider: target.provider,
      providerUserId: "synthetic",
      chatType: "private",
    },
    text: "/bind " + issued.code,
  });
  try {
    await entered.promise;
    const closing = owner.disposeAllAndWait();
    release.resolve();
    await Promise.allSettled([pending, closing]);
    expect(Boolean((await repo.readConfig()).bots[0]?.providerUserId)).toBe(false);
  } finally {
    release.resolve();
    await pending.catch(() => undefined);
  }
});

it("OW-P112：保存提交后恢复任务快照尚未返回，关闭只等待本机提交", async () => {
  const target = bot("telegram");
  await repo.writeConfig({ version: 3, bots: [target] });
  await repo.updateContext(target.id, () => ({
    botId: target.id,
    workspacePath: "/fixture",
    mode: "task",
    activeTaskId: "pending",
    privateBindingId: "original",
    updatedAt: 1,
  }));
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<null>();
  const owner = host(false, undefined, repo, async () => {
    entered.resolve();
    return resume.promise;
  });
  const saving = owner.saveBot({ previous: target, bot: { ...target, name: "saved" } });
  try {
    await entered.promise;
    await owner.disposeAllAndWait();
    expect((await repo.readConfig()).bots[0]?.name).toBe("saved");
  } finally {
    resume.resolve(null);
    await saving;
  }
});

it("OW-P112：保存撤销话题时关闭，已启动的本机读取先结束且不再开始下一次读取", async () => {
  const target = bot("feishu");
  await repo.writeConfig({ version: 3, bots: [target] });
  await repo.updateContext("topic", () => ({
    botId: target.id,
    workspacePath: "/fixture",
    mode: "draft",
    activeTaskId: null,
    updatedAt: 1,
    group: {
      chatId: "chat",
      threadId: "thread",
      enabled: true,
      name: "group",
      ownerId: target.providerUserId!,
      authorizationId: "original",
      taskIds: [],
      currentOptions: {},
    },
  }));
  const owner = host(false, undefined, repo);
  await owner.getConfig();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const read = repo.readState.bind(repo);
  vi.spyOn(repo, "readState")
    .mockImplementationOnce(read)
    .mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return read();
    });
  const reads = vi.spyOn(repo, "readConfig");
  const saving = owner
    .saveBot({ previous: target, bot: { ...target, providerUserId: undefined } })
    .then(
      () => true,
      () => false,
    );
  try {
    await Promise.race([
      entered.promise,
      saving.then(() => {
        throw new Error("topic cleanup not reached");
      }),
    ]);
    const count = reads.mock.calls.length;
    let closed = false;
    const done = owner.disposeAllAndWait().then(() => {
      closed = true;
    });
    await nextTurn();
    const early = closed;
    release.resolve();
    await Promise.all([done, saving]);
    expect({ early, moreReads: reads.mock.calls.length - count }).toEqual({
      early: false,
      moreReads: 0,
    });
    expect((await read()).bots.topic?.group?.enabled).toBe(false);
  } finally {
    release.resolve();
    await saving;
  }
});

// OW-P112：传输故意忽略取消信号，确保迟到的查询本身不能触发下一步操作。
it.each([
  { phase: "正常解绑", gets: 2, removes: 2 },
  { phase: "表情查询", gets: 2, removes: 0 },
  { phase: "首个删除", gets: 2, removes: 1 },
  { phase: "远端服务", gets: 1, removes: 0 },
  { phase: "撤销回执", gets: 1, removes: 0 },
  { phase: "直接关闭", gets: 1, removes: 0 },
  { phase: "远端离线", gets: 2, removes: 2 },
  { phase: "远端离线且删除失败", gets: 2, removes: 1 },
])(
  "OW-P112：话题解绑与关闭交错时保留必要清理，隔离迟到结果（$phase）",
  async ({ phase, gets, removes }) => {
    const remote = phase.startsWith("远端");
    const offline = phase.startsWith("远端离线");
    const offlineError = new Error("fixture offline");
    const target = bot(phase === "首个删除" ? "lark" : "feishu");
    const actor = {
      botId: target.id,
      provider: target.provider,
      providerUserId: target.providerUserId!,
      chatType: "group" as const,
      chatId: "chat",
      threadId: "thread",
      providerMessageId: "message",
    };
    const key = getBotConversationKey(actor);
    const reading = Promise.withResolvers<void>(),
      finishRead = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    let queries = 0,
      deletes = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/tenant_access_token/"))
        return Response.json({ code: 0, tenant_access_token: "fixture", expire: 60 });
      if (!url.includes("/reactions")) throw new Error("unexpected channel request");
      if (init.method === "GET") {
        queries++;
        if (queries === 2 && phase === "表情查询") await pause();
        const items =
          queries === 1
            ? []
            : ["first", "second"].map((reaction_id) => ({
                reaction_id,
                operator: { operator_type: "app", operator_id: target.feishuAppId },
                reaction_type: { emoji_type: "OneSecond" },
              }));
        return Response.json({
          code: 0,
          data: { items, has_more: queries === 2 && phase === "表情查询", page_token: "more" },
        });
      }
      if (init.method === "POST") waiting.resolve();
      if (init.method === "DELETE") {
        deletes++;
        if (phase === "远端离线且删除失败") throw new Error("fixture reaction unavailable");
        if (deletes === 1 && phase === "首个删除") await pause();
      }
      return Response.json({ code: 0, data: {} });
    });
    const admission = createBotTopicAdmission();
    const original = admission.capture(key);
    // 已发出的上一条输入仍在等回执，撤销准备只应阻止尚未发送的旧输入。
    const submitted =
      phase === "撤销回执"
        ? admission.run(key, original, async () => {
            await release.promise;
            return "accepted";
          })
        : undefined;
    const stop = vi.fn();
    const task = {
      readBotTopicExecution: async () => {
        reading.resolve();
        await finishRead.promise;
        return undefined;
      },
      invalidateBotTopicInputs: async () => {
        const invalidated = admission.invalidate(key);
        if (submitted) entered.resolve();
        await invalidated;
        if (phase === "直接关闭") await pause();
      },
      stopBotTopicExecution: stop,
      onDynamicTaskEvent: () => () => ({ dispose() {} }),
      getTaskSnapshot: async () => null,
    } as unknown as IZCodeTaskService;
    let unbinding = false;
    const send = vi
      .fn<(event: { channel: string }) => Promise<void>>()
      .mockResolvedValue(undefined);
    const broadcasts = () =>
      send.mock.calls.filter(([event]) => event.channel === "bots:group-state").length;
    await repo.writeConfig({ version: 3, bots: [target] });
    const owner = host(false, undefined, repo, undefined, {
      zcodeTaskService: task,
      broadcastService: { send } as never,
      remoteWorkspaceService: remote
        ? {
            isConnected: async () => true,
            ensureConnected: vi.fn(),
            getZCodeTaskService: async () => {
              if (unbinding && offline) throw offlineError;
              if (unbinding) await pause();
              return task;
            },
          }
        : undefined,
    });
    const previous = (await owner.getConfig()).bots[0]!;
    await repo.updateContext(key, () => ({
      botId: target.id,
      workspacePath: root,
      workspaceIdentity: remote ? "remote" : undefined,
      hostId: remote ? "remote" : "local",
      mode: "task",
      activeTaskId: "task",
      updatedAt: 1,
      group: {
        chatId: actor.chatId,
        threadId: actor.threadId,
        name: "group",
        enabled: true,
        ownerId: actor.providerUserId,
        authorizationId: "original",
        taskIds: ["task"],
        currentOptions: {},
        topicActive: true,
      },
    }));
    const inbound = owner.handleInboundMessage({
      actor,
      botId: target.id,
      text: "fixture",
      mentionedBot: true,
    });
    let save: Promise<unknown> | undefined;
    try {
      await Promise.race([
        Promise.all([reading.promise, waiting.promise]),
        inbound.then(() => {
          throw new Error("topic preparation ended early");
        }),
      ]);
      const before = broadcasts();
      if (phase === "直接关闭") {
        // 关闭本身仍须撤销已在准备的话题，不能一律跳过失效调用。
        let closed = false;
        const closing = owner.disposeAllAndWait().then(() => {
          closed = true;
        });
        await entered.promise;
        await nextTurn();
        expect(closed).toBe(false);
        release.resolve();
        await closing;
      } else {
        unbinding = true;
        save = owner.saveBot({ previous, bot: { ...previous, providerUserId: undefined } });
        if (offline) {
          await expect(save).rejects.toBe(offlineError);
          expect((await repo.readConfig()).bots[0]?.providerUserId).toBeUndefined();
        } else if (phase === "正常解绑") {
          await save;
          expect(broadcasts()).toBeGreaterThan(before);
        } else
          await Promise.race([
            entered.promise,
            save.then(() => {
              throw new Error("missing cancellation");
            }),
          ]);
        await owner.disposeAllAndWait();
        if (!offline) await save;
        expect((await repo.readState()).bots[key]?.group?.enabled).toBe(false);
      }
      expect(await inbound).toEqual([]);
      const next = admission.capture(key);
      const atClose = broadcasts();
      release.resolve();
      finishRead.resolve();
      if (submitted) expect(await submitted).toBe("accepted");
      await nextTurn();
      expect.soft(next).toBe(remote ? original : original + 1);
      expect.soft(admission.capture(key)).toBe(next);
      expect.soft(broadcasts()).toBe(atClose);
      expect.soft(stop).not.toHaveBeenCalled();
      expect.soft(queries).toBe(gets);
      expect.soft(deletes).toBe(removes);
      if (!remote)
        await expect(admission.run(key, original, async () => true)).rejects.toThrow(/cancelled/);
      await expect(admission.run(key, next, async () => true)).resolves.toBe(true);
    } finally {
      release.resolve();
      finishRead.resolve();
      await Promise.allSettled([inbound, save, submitted]);
      await owner.disposeAllAndWait();
    }
  },
);

// OW-P112：在真实项目路由取到撤销方法后暂停最后一次目录读取，不依赖此前查询的次数。
it.each(["正常", "转发前关闭", "更换连接", "已转发"])(
  "OW-P112：远端解绑撤销在转发前核对连接和本机发起方（%s）",
  async (phase) => {
    const target = bot("feishu");
    // 本机临时目录 root 可能带 Windows 盘符或反斜杠，远端项目应使用独立的 POSIX 路径。
    const workspacePath = "/work/bot";
    const workspaceIdentity = buildServerRemoteWorkspaceIdentity({
      serverId: "fixture",
      workspacePath,
    });
    const hostId = remoteHostIdFromWorkspaceIdentity(workspaceIdentity)!;
    const topic = {
      botId: target.id,
      chatType: "group" as const,
      chatId: "chat",
      threadId: "thread",
    };
    const key = getBotConversationKey(topic);
    const admission = createBotTopicAdmission();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    let checking = false;
    const invalidate = vi.fn(async () => {
      await admission.invalidate(key);
      if (phase === "已转发") await pause();
    });
    const connection = {
      owner: {},
      taskService: {
        get invalidateBotTopicInputs() {
          checking = true;
          return invalidate;
        },
      } as unknown as IZCodeTaskService,
      agentService: { syncAppRuntimePreferences: vi.fn() },
      modelSelectionService: { getView: vi.fn() },
      bindWorkspace: vi.fn(),
    };
    let online = connection;
    const remoteWorkspaceService = createBotProjectRuntime({
      remoteProjectService: {
        readDirectory: async () => {
          if (checking && (phase === "转发前关闭" || phase === "更换连接")) await pause();
          return {
            entries: [],
            hosts: [
              { id: hostId, membershipId: "member", kind: "server", target: null, position: 0 },
            ],
          };
        },
        connectHost: vi.fn(),
      },
      resolveOnline: () => online,
      onConnectionsChanged: vi.fn(),
      readBoundTargets: async () => [],
      readRuntimePreferences: async () => ({ askUserQuestionAutoResolutionEnabled: false }),
      warn: vi.fn(),
    });
    await repo.writeConfig({ version: 3, bots: [target] });
    const owner = host(false, undefined, repo, undefined, { remoteWorkspaceService });
    const previous = (await owner.getConfig()).bots[0]!;
    await repo.updateContext(key, () => ({
      botId: target.id,
      workspacePath,
      workspaceIdentity,
      hostId,
      mode: "task",
      activeTaskId: "task",
      updatedAt: 1,
      group: {
        chatId: topic.chatId,
        threadId: topic.threadId,
        name: "group",
        enabled: true,
        ownerId: target.providerUserId!,
        authorizationId: "original",
        taskIds: ["task"],
        currentOptions: {},
        topicActive: true,
      },
    }));
    const save = owner.saveBot({ previous, bot: { ...previous, providerUserId: undefined } });
    try {
      if (phase === "正常") await save;
      else
        await Promise.race([
          entered.promise,
          save.then(() => {
            throw new Error("missing lease check");
          }),
        ]);
      if (phase === "更换连接") {
        online = { ...connection, owner: {} };
        release.resolve();
        await expect(save).rejects.toThrow(/connection changed/);
      }
      await owner.disposeAllAndWait();
      const next = admission.capture(key);
      release.resolve();
      await nextTurn();
      const forwarded = phase === "正常" || phase === "已转发";
      expect(invalidate.mock.calls).toStrictEqual(
        forwarded ? [[{ taskId: "task", workspacePath, workspaceIdentity }]] : [],
      );
      expect(next).toBe(forwarded ? 1 : 0);
      await expect(admission.run(key, next, async () => true)).resolves.toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([save, owner.disposeAllAndWait()]);
    }
  },
);

// OW-P112：真实 RPC 断开时客户端已结束等待，但服务内已经申请的文件锁仍会继续执行。
it.each([
  ["getStatus", "config"],
  ["getConfig", "config"],
  ["getStorageIssues", "config"],
  ["createBindCode", "config"],
  ["getStatus", "state"],
  ["getBotStates", "state"],
] as const)("OW-P112：设置页 %s 在 %s 文件锁上等待时关闭不会重建目录", async (method, kind) => {
  const target = { ...bot("lark"), providerUserId: undefined };
  await repo.writeConfig({ version: 3, bots: [target] });
  const link = windows().requester.bridge;
  const owner = host(false, link, repo);
  await owner.getConfig();
  const attachment = link.attach(owner);
  const [left, right] = createQueuePair();
  const client = new ChannelClient(left);
  const server = new ChannelServer(right, "fixture");
  server.registerChannel(IBotsService.channelName, ProxyChannel.fromService(attachment.service));
  const remote = ProxyChannel.toService<IBotsService>(client.getChannel(IBotsService.channelName));
  const blocked = vi.spyOn(
    repo,
    method === "createBindCode" ? "prepareBindCode" : kind === "state" ? "readState" : "readConfig",
  );
  const otherFile = kind === "state" ? repo.readConfig.bind(repo) : repo.readState.bind(repo);
  const folder = getAppConfigDir();
  let closed = false,
    early = false;
  const close = () => {
    attachment.dispose();
    client.dispose();
    server.dispose();
  };
  try {
    await withFileLock(join(folder, `bot-${kind}.v3.json`), async () => {
      const pending =
        method === "createBindCode"
          ? remote.createBindCode({ botId: target.id, requestId: crypto.randomUUID() })
          : remote[method]();
      void pending.catch(() => undefined);
      await wait(() => expect(blocked.mock.calls.length).toBeGreaterThan(0));
      close();
      void owner.disposeAllAndWait().then(() => {
        closed = true;
      });
      await otherFile();
      await nextTurn();
      early = closed;
      if (early) await rename(folder, join(root, "retired"));
    });
    await owner.disposeAllAndWait();
    await Promise.allSettled(blocked.mock.results.map((entry) => entry.value));
    await nextTurn();
    if (!early) await rename(folder, join(root, "retired"));
    const created = await readdir(folder).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    expect({ early, created: created.length }).toEqual({ early: false, created: 0 });
  } finally {
    close();
    await owner.disposeAllAndWait();
  }
});

it("OW-P112：设置页已关闭后拒绝新读取和签发，不再初始化存储", async () => {
  const owner = host(false, undefined, repo);
  await owner.getConfig();
  await owner.disposeAllAndWait();
  const folder = getAppConfigDir();
  await rename(folder, join(root, "retired"));
  const calls = await Promise.allSettled([
    owner.getConfig(),
    owner.getStatus(),
    owner.getBotStates(),
    owner.getStorageIssues(),
    owner.createBindCode({ botId: "fixture" }),
  ]);
  expect(calls.every((result) => result.status === "rejected")).toBe(true);
  await expect(readdir(folder)).rejects.toMatchObject({ code: "ENOENT" });
});

it("OW-P112：主动恢复还在等待任务快照时关闭，迟到快照不提交恢复", async () => {
  const target = bot("feishu");
  await repo.writeConfig({ version: 3, bots: [target] });
  await repo.updateContext(target.id, () => ({
    botId: target.id,
    workspacePath: "/fixture",
    mode: "task",
    activeTaskId: "pending",
    privateBindingId: "initial",
    updatedAt: 1,
  }));
  const entered = Promise.withResolvers<void>();
  const snapshot = Promise.withResolvers<null>();
  const recover = vi.spyOn(repo, "recoverStorage");
  const owner = host(true, undefined, repo, async () => {
    entered.resolve();
    return snapshot.promise;
  });
  await entered.promise;
  const folder = getAppConfigDir();
  await writeFile(join(folder, "bot-state.v3.json"), "{");
  const issues = await owner.getStorageIssues();
  expect(issues.map((issue) => issue.kind)).toEqual(["state"]);
  const pending = owner.recoverStorage(issues).then(
    () => true,
    () => false,
  );
  try {
    await owner.disposeAllAndWait();
    await rename(folder, join(root, "retired"));
    snapshot.resolve(null);
    await pending;
    expect(recover).not.toHaveBeenCalled();
    await expect(readdir(folder)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    snapshot.resolve(null);
    await pending;
  }
});

it("OW-P112：主动恢复已经进入本机提交时关闭要等待它完成", async () => {
  const owner = host(false, undefined, repo);
  await owner.getConfig();
  await writeFile(join(getAppConfigDir(), "bot-state.v3.json"), "{");
  const issues = await owner.getStorageIssues();
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const commit = repo.recoverStorage.bind(repo);
  vi.spyOn(repo, "recoverStorage").mockImplementation(async (input) => {
    entered.resolve();
    await resume.promise;
    await commit(input);
  });
  const pending = owner.recoverStorage(issues);
  await entered.promise;
  let early = false;
  const done = owner.disposeAllAndWait().then(() => {
    early = true;
  });
  try {
    await repo.readConfig();
    await nextTurn();
    expect(early).toBe(false);
  } finally {
    resume.resolve();
    await Promise.all([done, pending]);
  }
  expect(await repo.getStorageIssues()).toEqual([]);
});

it("OW-P112：关闭不等挂起的任务快照，迟到的失败不会重新读取配置", async () => {
  const target = bot("feishu");
  await repo.writeConfig({ version: 3, bots: [target] });
  await repo.updateContext(target.id, () => ({
    botId: target.id,
    workspacePath: "/fixture",
    mode: "task",
    activeTaskId: "pending",
    privateBindingId: "initial",
    updatedAt: 1,
  }));
  const snapshot = Promise.withResolvers<null>();
  const entered = Promise.withResolvers<void>();
  const reads = vi.spyOn(repo, "readConfig");
  const owner = host(true, undefined, repo, async () => {
    entered.resolve();
    return snapshot.promise;
  });
  await entered.promise;
  try {
    await owner.disposeAllAndWait();
    const count = reads.mock.calls.length;
    snapshot.reject(new Error("synthetic cancellation"));
    await nextTurn();
    expect(reads.mock.calls.length).toBe(count);
  } finally {
    snapshot.resolve(null);
  }
});

it("OW-P112：未完成的菜单请求不阻塞关闭，迟到成功不启动轮询", async () => {
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  await repo.writeConfig({ version: 3, bots: [bot("telegram")] });
  const network = vi.fn(async () => {
    entered.resolve();
    return response.promise;
  });
  vi.stubGlobal("fetch", network);
  const owner = host(true, undefined, repo);
  await entered.promise;
  try {
    await owner.disposeAllAndWait();
    response.resolve(Response.json({ ok: true }));
    await nextTurn();
    expect(network).toHaveBeenCalledOnce();
  } finally {
    response.resolve(Response.json({ ok: true }));
  }
});

it("OW-P112：主动恢复后 Telegram 重新接收，Host 关闭后不重新启动", async () => {
  const target = bot("telegram");
  await repo.writeConfig({ version: 3, bots: [target] });
  const owner = host();
  await wait(() => expect(active("telegram")).toHaveLength(1));
  await writeFile(join(getAppConfigDir(), "bot-state.v3.json"), "{");
  const issues = await owner.getStorageIssues();
  expect(issues.map((issue) => issue.kind)).toEqual(["state"]);
  await owner.recoverStorage(issues);
  await wait(() => expect(methods.filter((method) => method === "getUpdates")).toHaveLength(2));
  expect(active("telegram")).toHaveLength(1);
  await owner.disposeAllAndWait();
  expect(active("telegram")).toHaveLength(0);
});

it.each(channels)("%s 接管先于配置通知时，释放旧锁且不发起渠道请求", async (provider) => {
  const target = bot(provider);
  await repo.writeConfig({ version: 3, bots: [target] });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const release = vi.fn(async () => {});
  const { runtime, deps } = channel(provider, async () => {
    entered.resolve();
    await resume.promise;
    return { release };
  });
  try {
    await runtime.refresh();
    await entered.promise;
    await repo.writeConfig({ version: 3, bots: [{ ...target, enabled: false }] });
    resume.resolve();
    await wait(() =>
      expect(release.mock.calls.length + connections.length + methods.length).toBeGreaterThan(0),
    );
    expect(methods).toEqual([]);
    expect(connections).toHaveLength(0);
    expect(release).toHaveBeenCalledOnce();
    await wait(() =>
      expect(deps.statusSink.setRuntimeStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "disabled" }),
      ),
    );
  } finally {
    resume.resolve();
    await runtime.dispose();
  }
});

// OW-P110：同一批等待期间即使恢复 enabled，也不能交给旧接收连接继续处理。
it.each(["telegram", "weixin"] as const)(
  "%s 同批第一条接收后停用再启用，旧连接不提交第二条",
  async (provider) => {
    const target = bot(provider);
    await repo.writeConfig({ version: 3, bots: [target] });
    const release = vi.fn(async () => {});
    const { runtime, deps, writeCursor } = channel(provider, async () => ({ release }));
    deps.processProviderCallback.mockImplementationOnce(async () => {
      await repo.writeConfig({ version: 3, bots: [{ ...target, enabled: false }] });
      await repo.writeConfig({ version: 3, bots: [target] });
      return { ok: true, replies: [] };
    });
    try {
      await runtime.refresh();
      await wait(() => expect(incoming.has(provider)).toBe(true));
      await incoming.get(provider)!(
        provider === "telegram"
          ? { ok: true, result: [{ update_id: 1 }, { update_id: 2 }] }
          : {
              ret: 0,
              get_updates_buf: "after",
              msgs: [1, 2].map((id) => ({
                message_id: id,
                from_user_id: "member",
                message_type: 1,
                item_list: [{ type: 1, text_item: { text: "输入" } }],
              })),
            },
      );
      await wait(() =>
        expect(
          release.mock.calls.length + deps.processProviderCallback.mock.calls.length,
        ).toBeGreaterThan(1),
      );
      expect(deps.processProviderCallback).toHaveBeenCalledOnce();
      expect(writeCursor).toHaveBeenCalledTimes(provider === "telegram" ? 1 : 0);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  },
);

it.each(channels)("%s 停用已保存、通知未到，旧连接不处理新消息或推进游标", async (provider) => {
  const target = bot(provider);
  await repo.writeConfig({ version: 3, bots: [target] });
  const release = vi.fn(async () => {});
  const { runtime, deps, writeCursor } = channel(provider, async () => ({ release }));
  const deliver = async (id: number) => {
    const data =
      provider === "telegram"
        ? { ok: true, result: [{ update_id: id, message: { text: "hello" } }] }
        : provider === "weixin"
          ? {
              ret: 0,
              get_updates_buf: "next-" + id,
              msgs: [
                {
                  message_id: id,
                  from_user_id: "recipient",
                  message_type: 1,
                  item_list: [{ type: 1, text_item: { text: "hello" } }],
                },
              ],
            }
          : { event: { message: { message_id: String(id) } } };
    await (incoming.get(provider) ?? incoming.get("socket"))!(data);
  };
  try {
    await runtime.refresh();
    await wait(() => expect(active(provider)).toHaveLength(1));
    await deliver(1);
    const polling = provider === "telegram" || provider === "weixin";
    await wait(() => {
      expect(deps.processProviderCallback).toHaveBeenCalledOnce();
      expect(writeCursor).toHaveBeenCalledTimes(polling ? 1 : 0);
      expect(connections).toHaveLength(polling ? 2 : 1);
    });
    await repo.writeConfig({ version: 3, bots: [{ ...target, enabled: false }] });
    await deliver(2);
    await wait(() =>
      expect(
        release.mock.calls.length + deps.processProviderCallback.mock.calls.length,
      ).toBeGreaterThan(1),
    );
    expect(deps.processProviderCallback).toHaveBeenCalledOnce();
    expect(writeCursor).toHaveBeenCalledTimes(polling ? 1 : 0);
    expect(connections).toHaveLength(polling ? 2 : 1);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await runtime.dispose();
  }
});

// OW-P131：微信凭据加载抛错和飞书后台运行时异常必须被显式收口，不能触发 unhandledRejection。
it("OW-P131：微信凭据加载临时失败退避重试且不触发 unhandledRejection", async () => {
  const target = bot("weixin");
  await repo.writeConfig({ version: 3, bots: [target] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const release = vi.fn(async () => {});
  const { runtime, deps } = channel("weixin", async () => ({ release }));
  let loads = 0;
  deps.credentialService.load = async (key: string) => {
    loads += 1;
    // 第 1 次在 reconcile 读取指纹时成功，第 2 次在 pollBot 内模拟钥匙串锁定抛错。
    if (loads === 2) throw new Error("keyring locked");
    return key;
  };
  try {
    await runtime.refresh();
    await wait(() =>
      expect(deps.logger.warn).toHaveBeenCalledWith(
        undefined,
        expect.stringContaining("weixin credential load failed"),
      ),
    );
    await nextTurn();
    expect(unhandled).toEqual([]);
    expect(deps.statusSink.setRuntimeStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: target.id,
        provider: "weixin",
        status: "error",
        message: expect.stringContaining("keyring locked"),
      }),
    );
  } finally {
    await runtime.dispose();
    process.off("unhandledRejection", onUnhandled);
  }
});

it("OW-P131：飞书后台 runtime 意外抛错时显式告警收口，不触发 unhandledRejection", async () => {
  const target = bot("feishu");
  await repo.writeConfig({ version: 3, bots: [target] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const { runtime, deps } = channel("feishu", async () => {
    throw new Error("lock io failed");
  });
  deps.statusSink.setRuntimeStatus.mockImplementation((status: { status?: string }) => {
    if (status.status === "error") throw new Error("unexpected sink failure");
  });
  try {
    await runtime.refresh();
    await wait(() =>
      expect(deps.logger.warn).toHaveBeenCalledWith(
        undefined,
        expect.stringContaining("Feishu WebSocket stopped unexpectedly"),
      ),
    );
    await nextTurn();
    expect(unhandled).toEqual([]);
  } finally {
    await runtime.dispose();
    process.off("unhandledRejection", onUnhandled);
  }
});

// OW-P106、OW-P110：文件通知丢失时，恢复周期必须能识别另一窗口删除机器人、移除凭据或轮换凭据引用。
it.each(["deleted", "secret-removed", "credential-rotated"] as const)(
  "OW-P106：漏掉配置通知时恢复周期处理 %s 变更",
  async (scenario) => {
    watcher.missed = true;
    watcher.count = 0;
    const target = bot("feishu");
    await repo.writeConfig({ version: 3, bots: [target] });
    const intervals = vi.spyOn(globalThis, "setInterval");
    const owner = host();
    const tick = intervals.mock.calls.find(([, ms]) => ms === 10_000)?.[0];
    expect(typeof tick).toBe("function");
    await wait(() => expect(active("feishu")).toHaveLength(1));
    const initialConnection = connections.at(-1)!;
    if (scenario === "deleted") {
      await repo.writeConfig({ version: 3, bots: [] });
    } else if (scenario === "secret-removed") {
      await repo.writeConfig({
        version: 3,
        bots: [{ ...target, credentialRef: undefined, feishuAppId: undefined }],
      });
    } else {
      await repo.writeConfig({
        version: 3,
        bots: [{ ...target, credentialRef: "ref-feishu-v2" }],
      });
    }
    (tick as () => void)();
    await wait(() => expect(initialConnection.closed).toBe(true));
    if (scenario === "credential-rotated") {
      await wait(() => expect(active("feishu")).toHaveLength(1));
      expect(connections.filter((item) => item.provider === "feishu")).toHaveLength(2);
    } else {
      expect(active("feishu")).toHaveLength(0);
    }
    await owner.disposeAllAndWait();
  },
);

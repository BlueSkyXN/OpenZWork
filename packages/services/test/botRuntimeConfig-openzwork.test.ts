import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotConfig, BotProvider } from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { createDefaultBotCommands } from "../src/bots/config.js";
import { createFeishuChannelRuntime } from "../src/bots/feishuChannelRuntime.js";
import { BotsRepo } from "../src/bots/repo.js";
import { createTelegramChannelRuntime } from "../src/bots/telegramChannelRuntime.js";
import { createWeixinChannelRuntime } from "../src/bots/weixinChannelRuntime.js";
import { setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

// OW-P106：各 Host 共用临时文件和真实账号锁，只替换渠道传输，按实际请求和关闭事件计数。
const connections = vi.hoisted(() => [] as { provider: string; closed: boolean }[]);
const incoming = vi.hoisted(() => new Map<string, (data: unknown) => void | Promise<void>>());
// OW-P110：只在恢复周期测试里模拟丢失目录通知，其他用例继续走真实文件监听。
const watcher = vi.hoisted(() => ({ missed: false, count: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...fs,
    watch: (...args: unknown[]) => {
      if (!watcher.missed) return Reflect.apply(fs.watch, fs, args);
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
    provider: string;
    constructor(options: { domain: string }) {
      this.provider = options.domain;
    }
    wsConfig = { getWSInstance: () => ({ readyState: this.closed ? 3 : 1 }) };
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

function host(runStartupBackgroundTasks = true) {
  const service = createBotsService({
    repo: new BotsRepo(),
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
      getTaskSnapshot: async () => null,
      onDynamicTaskEvent: () => () => ({ dispose() {} }),
    } as unknown as IZCodeTaskService,
  });
  hosts.push(service);
  return service;
}
type Host = ReturnType<typeof host>;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setDataBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

it.each(channels)(
  "%s 在其他窗口停用后关闭接收并退出等待，重开和重启均只连一次",
  async (provider) => {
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

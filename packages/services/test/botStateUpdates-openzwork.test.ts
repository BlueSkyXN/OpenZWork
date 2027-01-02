import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotActor, BotConfig, BotContextState, ZCodeStreamEvent } from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import {
  createBotProjectRuntime,
  type BotRemoteRuntimeService,
} from "../src/bot-project-runtime/index.js";
import { BOTS_STATE_FILE, createDefaultBotCommands } from "../src/bots/config.js";
import { getBotConversationKey } from "../src/bots/groupSessions.js";
import { BotsRepo } from "../src/bots/repo.js";
import { projectSelectionId } from "../src/project-catalog/index.js";
import { createTelegramChannelRuntime } from "../src/bots/telegramChannelRuntime.js";
import { createWeixinChannelRuntime } from "../src/bots/weixinChannelRuntime.js";
import { createFeishuChannelRuntime } from "../src/bots/feishuChannelRuntime.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import type { BroadcastMessage } from "../src/broadcast/broadcast.js";
import type { BotTaskBroadcastPayload } from "@zcode/shared";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "@zcode/shared";
import { ChannelClient, ChannelServer, createQueuePair, ProxyChannel } from "@zcode/rpc";

// OW-P093：只截取 Host 交给轮询器的读写入口，不启动联网轮询。
vi.mock("../src/bots/telegramChannelRuntime.js", { spy: true });
vi.mock("../src/bots/weixinChannelRuntime.js", { spy: true });
vi.mock("../src/bots/feishuChannelRuntime.js", { spy: true });
const services: ReturnType<typeof createBotsService>[] = [];
const activePolls = new Set<() => Promise<void>>();
const selection = { providerId: "demo", modelId: "model" };
const workspacePath = "/fixture";
const owner = "owner";
let root: string;
let a: BotsRepo;
let b: BotsRepo;
const writes: { url: string; body: string }[] = [];
function bot(id: string, provider: BotConfig["provider"] = "telegram"): BotConfig {
  return {
    id,
    provider,
    enabled: true,
    name: id,
    providerUserId: owner + "-" + id,
    credentialRef: "ref-" + id,
    allowedWorkspaces: ["*"],
    allowedCommands: createDefaultBotCommands(),
    currentOptions: {},
    replyMode: "summary_changes",
  };
}
const left = bot("left", "feishu"),
  right = bot("right");
const actor = (bot: BotConfig): BotActor => ({
  botId: bot.id,
  provider: bot.provider,
  providerUserId: bot.providerUserId!,
  chatType: "private",
});
function existing(bot: BotConfig): BotContextState {
  return {
    botId: bot.id,
    workspacePath,
    hostId: "local",
    mode: "task",
    activeTaskId: "old-" + bot.id,
    privateBindingId: "binding-" + bot.id,
    updatedAt: 1,
  };
}
function host(
  repo: BotsRepo,
  credentials = new Map<string, string>(),
  broadcast?: (message: BroadcastMessage) => Promise<void>,
  remote?: IZCodeTaskService | BotRemoteRuntimeService,
  readSetting?: () => Promise<{ locale: string }>,
  readCredential?: (key: string) => Promise<string | null>,
) {
  const save = vi.fn(async (key: string, value: string) => {
    credentials.set(key, value);
  });
  const subscriptions: {
    taskId: string;
    listener: (event: ZCodeStreamEvent) => Promise<void> | void;
  }[] = [];
  const createTask = vi.fn(async () => ({ taskId: "fresh", workspacePath, provider: "glm" }));
  const sendPrompt = vi.fn(
    async (_input: {
      taskId: string;
      content: string;
      traceId: string;
    }): Promise<CommandAck | void> => {},
  );
  const task = {
    createTask,
    sendPrompt,
    stopGeneration: vi.fn(),
    respondPermission: vi.fn(async (_input: { requestId: string }) => true),
    respondElicitation: vi.fn(async (_input: { requestId: string }) => true),
    deleteTask: vi.fn(async () => {}),
    resumeTask: vi.fn(),
    setModel: vi.fn(),
    setMode: vi.fn(),
    setConfigOption: vi.fn(),
    getTaskModelSelection: async () => selection,
    getTaskConfigOptions: async () => [],
    getTaskSnapshot: async () => null,
    listDeletedTaskIds: async () => [],
    listTasks: async () => [],
    getBotGroupTaskBlockReason: async () => null,
    submitBotGroupInput: vi.fn(async ({ commandId }: { commandId: string; taskId: string }) => ({
      status: "accepted",
      commandId,
      result: { type: "inputAccepted", inputId: commandId, delivery: "startNow" },
    })),
    onDynamicTaskEvent:
      ({ taskId }: { taskId: string }) =>
      (listener: (typeof subscriptions)[number]["listener"]) => {
        subscriptions.push({ taskId, listener });
        return { dispose() {} };
      },
  };
  const project = {
    id: "fixture",
    hostId: "local",
    name: "Fixture",
    roots: [{ rootPath: workspacePath, position: 0, isPrimary: true }],
    deleted: false,
    position: 0,
  };
  const readProjects = vi.fn(async (_target?: { hostId?: string }) => [project]);
  const readDirectory = vi.fn(
    async (): Promise<{ hosts: unknown[]; entries: unknown[] }> => ({ hosts: [], entries: [] }),
  );
  const getView = vi.fn(async () => ({
    preferredSelection: selection,
    effectiveSelection: selection,
    providers: [],
  }));
  const service = createBotsService({
    repo,
    ...(broadcast ? { broadcastService: { send: broadcast } as never } : {}),
    runStartupBackgroundTasks: false,
    ...(readSetting ? { settingService: { get: readSetting } as never } : {}),
    credentialService: {
      load:
        readCredential ??
        (async (key) => credentials.get(key) ?? (key.startsWith("ref-") ? "fixture" : null)),
      save,
      delete: async (key) => {
        credentials.delete(key);
      },
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
    },
    projectService: {
      readProjects,
      readTree: vi.fn(async () => ({ projects: [project], tasks: [] })),
      prepareSession: vi.fn(async () => ({
        workspacePath,
        projectId: project.id,
        additionalDirectories: [],
      })),
    } as never,
    modelSelectionService: { getView: getView as never },
    remoteProjectService: { readDirectory } as never,
    ...(remote
      ? {
          remoteWorkspaceService:
            "getZCodeTaskService" in remote
              ? remote
              : {
                  isConnected: async () => true,
                  ensureConnected: async () => ({ ok: true as const }),
                  getZCodeTaskService: async () => remote,
                  getModelSelectionService: async () => ({ getView: getView as never }),
                },
        }
      : {}),
    zcodeTaskService: task as unknown as IZCodeTaskService,
  });
  services.push(service);
  const inbound = (who: BotActor, text: string) =>
    service.handleInboundMessage({ botId: who.botId, actor: who, text });
  const cursor = vi.mocked(createTelegramChannelRuntime).mock.calls.at(-1)![0];
  const weixin = vi.mocked(createWeixinChannelRuntime).mock.calls.at(-1)![0];
  const feishu = vi.mocked(createFeishuChannelRuntime).mock.calls.at(-1)![0];
  return {
    service,
    feishu,
    task,
    subscriptions,
    inbound,
    cursor,
    weixin,
    save,
    readProjects,
    readDirectory,
    project,
    getView,
  };
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bot-state-"));
  setDataBaseDir(root);
  writes.length = 0;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/tenant_access_token/internal"))
      return Response.json({ code: 0, tenant_access_token: "fixture" });
    if (url.includes("/reactions"))
      return Response.json({ code: 0, data: { reaction_id: "reaction" } });
    if (
      url.endsWith("/sendMessage") ||
      url.endsWith("/sendmessage") ||
      url.includes("/im/v1/messages")
    )
      writes.push({ url, body: String(init.body) });
    return Response.json({
      ok: true,
      code: 0,
      ret: 0,
      data: { message_id: "om_card" },
      result: { message_id: url.endsWith("/sendMessage") ? writes.length : 1 },
    });
  });
  a = new BotsRepo();
  b = new BotsRepo();
  await a.writeConfig({ version: 3, bots: [left, right] });
  await a.writeState({
    version: 3,
    bots: { left: existing(left), right: { ...existing(right), telegramOffset: 110 } },
  });
});
afterEach(async () => {
  // 用例超时不会退出等待请求的函数，恢复 fetch 和清理数据前先停掉独立轮询器。
  await Promise.all(Array.from(activePolls, (dispose) => dispose()));
  await Promise.all(services.splice(0).map((s) => s.disposeAllAndWait()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setDataBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

// 旧实现把窗口 A 读到的整份快照带到写锁；新实现到锁内才读取。在两者取得写锁前插入窗口 B 的提交。
function interleave(repo: BotsRepo, other: () => Promise<void>) {
  const write = repo.writeState.bind(repo),
    update = repo.updateState.bind(repo);
  let ran = false;
  const once = async () => {
    if (!ran) {
      ran = true;
      await other();
    }
  };
  vi.spyOn(repo, "writeState").mockImplementationOnce(async (state) => {
    await once();
    return write(state);
  });
  vi.spyOn(repo, "updateState").mockImplementationOnce(async (...args) => {
    await once();
    return update(...args);
  });
  return () => expect(ran).toBe(true);
}
it.each([false, true])("另一机器人轮询的已提交游标不被 /new 覆盖，交错 %s", async (concurrent) => {
  const A = host(a),
    B = host(b);
  const advance = () => B.cursor.writeTelegramOffset(right.id, 111);
  const check = concurrent ? interleave(a, advance) : undefined;
  if (!concurrent) await advance();
  await A.inbound(actor(left), "/new");
  check?.();
  expect(await B.cursor.readTelegramOffset(right.id)).toBe(111);
  expect((await b.readState()).bots.left).toMatchObject({ mode: "draft", activeTaskId: null });
});
it("两个窗口分别 /new 后重启，下一条输入、订阅和实际回复都走新任务", async () => {
  const A = host(a),
    B = host(b);
  const check = interleave(a, async () => {
    await B.inbound(actor(right), "/new");
  });
  await A.inbound(actor(left), "/new");
  check();
  await Promise.all([A.service.disposeAllAndWait(), B.service.disposeAllAndWait()]);
  const restart = host(new BotsRepo()),
    second = host(new BotsRepo());
  expect(await second.cursor.readTelegramOffset(right.id)).toBe(110);
  const restored = (await new BotsRepo().readState()).bots.right;
  expect.soft(restored).toMatchObject({ mode: "draft", activeTaskId: null, telegramOffset: 110 });
  await restart.inbound(actor(right), "next");
  await vi.waitFor(() => expect(restart.task.sendPrompt).toHaveBeenCalledOnce());
  expect.soft(restart.task.sendPrompt.mock.calls[0]![0].taskId).toBe("fresh");
  expect(restart.subscriptions.map((s) => s.taskId)).toEqual(["fresh"]);
  expect((await new BotsRepo().readState()).bots.right?.activeTaskId).toBe("fresh");
  const emit = restart.subscriptions[0]!.listener;
  for (const part of [
    { type: "task_run_started", startedAt: 1 },
    { type: "agent_message_chunk", content: "synthetic reply" },
    { type: "task_complete", stopReason: "end_turn" },
  ]) {
    await emit({
      ...part,
      taskId: "fresh",
      inputId: "input",
      traceId: "input",
    } as ZCodeStreamEvent);
  }
  const sent = writes.filter((w) => w.url.endsWith("/sendMessage"));
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]!.body)).toMatchObject({
    chat_id: right.providerUserId,
    text: "synthetic reply",
  });
});
it("同会话交错写入只更新自己的字段，保留新草稿和新游标", async () => {
  const A = host(a),
    B = host(b);
  const check = interleave(a, () => B.cursor.writeTelegramOffset(right.id, 111));
  await A.inbound(actor(right), "/new");
  check();
  expect((await a.readState()).bots.right).toMatchObject({
    mode: "draft",
    activeTaskId: null,
    telegramOffset: 111,
  });
});
it("同会话微信游标按轮询方提交的不透明值保存，不按大小或字典序推断", async () => {
  const wx = bot("wx", "weixin");
  await a.writeConfig({ version: 3, bots: [left, wx] });
  await a.updateContext(wx.id, () => ({ ...existing(wx), weixinGetUpdatesBuf: "z" }));
  const A = host(a),
    B = host(b);
  const check = interleave(a, () => B.weixin.writeWeixinGetUpdatesBuf(wx.id, "a"));
  await A.inbound(actor(left), "/new");
  check();
  expect(await B.weixin.readWeixinGetUpdatesBuf(wx.id)).toBe("a");
});
it("同一机器人两个话题的补读检查点互不覆盖，私聊与群主聊天仍独立", async () => {
  const A = host(a),
    B = host(b);
  const topic = (threadId?: string): BotActor => ({
    ...actor(left),
    chatType: "group",
    chatId: "oc_team",
    threadId,
  });
  const threads = [topic(), topic("one"), topic("two")];
  await a.updateState((state) => {
    for (const t of threads)
      state.bots[getBotConversationKey(t)] = {
        ...existing(left),
        privateBindingId: undefined,
        group: {
          enabled: true,
          ownerId: left.providerUserId!,
          name: "team",
          chatId: t.chatId!,
          threadId: t.threadId,
          authorizationId: "auth",
          taskIds: ["old-left"],
          currentOptions: {},
          topicActive: true,
        },
      };
    return true;
  });
  const background = (h: ReturnType<typeof host>, thread: string) =>
    h.service.handleInboundMessage({
      botId: left.id,
      actor: topic(thread),
      text: "@other",
      mentionedBot: false,
      contentParts: [
        {
          type: "channelMention",
          channel: "feishu",
          refId: "ref",
          entityType: "user",
          targetId: "ou_other",
          idType: "open_id",
          name: "other",
        },
      ],
    });
  const check = interleave(a, async () => {
    await background(B, "two");
  });
  await background(A, "one");
  check();
  const { bots } = await b.readState();
  for (const thread of ["one", "two"])
    expect(
      bots[getBotConversationKey(topic(thread))]?.group?.backgroundHistory?.revision,
    ).toBeTruthy();
  expect(bots[getBotConversationKey(topic())]?.group?.backgroundHistory).toBeUndefined();
  expect(bots.left?.activeTaskId).toBe("old-left");
});
const permission = {
  requestId: "request",
  optionId: "permit",
  command: "approve" as const,
  label: "ok",
  response: { decision: "allow" as const },
};
it.each(["cursor", "question", "new", "replacement"])(
  "同会话的审批回执迟到时保留 %s",
  async (kind) => {
    await a.updateContext(right.id, (current) => ({
      ...current!,
      pendingPermissionOptions: [permission],
    }));
    const A = host(a),
      B = host(b);
    const question = {
      taskId: "old-right",
      requestId: "question",
      runId: "run",
      currentQuestionIndex: 0,
      questions: [],
      answers: {},
    };
    A.task.respondPermission.mockImplementationOnce(async () => {
      if (kind === "new") await B.inbound(actor(right), "/new");
      if (kind === "cursor") await B.cursor.writeTelegramOffset(right.id, 115);
      if (kind === "question")
        await b.updateContext(right.id, (current) => ({
          ...current!,
          pendingElicitation: question,
        }));
      if (kind === "replacement")
        await b.updateContext(right.id, (current) => ({
          ...current!,
          pendingPermissionOptions: [{ ...permission, requestId: "later" }],
        }));
      return true;
    });
    await A.inbound(actor(right), "/permission 1");
    expect(A.task.respondPermission).toHaveBeenCalledOnce();
    const state = (await a.readState()).bots.right!;
    if (kind === "new") {
      expect(state.activeTaskId).toBeNull();
      expect(state.pendingPermissionOptions).toBeUndefined();
    } else if (kind === "replacement") {
      expect(state.pendingPermissionOptions).toEqual([{ ...permission, requestId: "later" }]);
    } else {
      expect(state.pendingPermissionOptions?.[0]?.handledAt).toBeTruthy();
      if (kind === "cursor") expect(state.telegramOffset).toBe(115);
      if (kind === "question") expect(state.pendingElicitation).toEqual(question);
    }
  },
);
it("旧草稿创建任务期间再次 /new，保留新草稿并撤销未提交的临时任务", async () => {
  const A = host(a),
    B = host(b);
  await A.inbound(actor(right), "/new");
  A.task.createTask.mockImplementationOnce(async () => {
    await B.inbound(actor(right), "/new");
    return { taskId: "stale", workspacePath, provider: "glm" };
  });
  await expect(A.inbound(actor(right), "late")).rejects.toThrow(/changed/);
  expect(A.task.deleteTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: "stale" }));
  expect(A.task.sendPrompt).not.toHaveBeenCalled();
  expect((await a.readState()).bots.right?.activeTaskId).toBeNull();
});
it.each(["binding", "task", "recovery"])(
  "命令准备期间切换 %s，旧命令不能覆盖新会话",
  async (kind) => {
    const A = host(a);
    const check = interleave(a, async () => {
      if (kind === "recovery") {
        await writeFile(join(getAppConfigDir(), BOTS_STATE_FILE), "{");
        await b.recoverStorage(await b.getStorageIssues());
      }
      await b.updateContext(right.id, () => ({
        ...existing(right),
        privateBindingId: kind === "binding" ? "rebound" : "binding-right",
        activeTaskId: kind === "task" ? "changed" : "old-right",
        telegramOffset: 125,
      }));
    });
    await expect(A.inbound(actor(right), "/new")).rejects.toThrow(/changed/);
    check();
    expect((await b.readState()).bots.right).toMatchObject({
      mode: "task",
      activeTaskId: kind === "task" ? "changed" : "old-right",
      privateBindingId: kind === "binding" ? "rebound" : "binding-right",
      telegramOffset: 125,
    });
  },
);

// OW-P094：使用 iLink 回调的发送者和消息编号，扫码返回的机器人账号与收件人不同。
const wx = bot("wx", "weixin");
const member = "sender";
function receive(
  h: ReturnType<typeof host>,
  id: string,
  text = "你好",
  from = member,
  context = "synthetic-context",
) {
  return h.service.handleProviderCallbackResponse("weixin", {
    botId: wx.id,
    messages: [{ id, from, text, context_token: context }],
  });
}
const outgoing = () =>
  writes.filter((w) => w.url.endsWith("/sendmessage")).map((w) => JSON.parse(w.body).msg);
async function setupWeixin(state?: BotContextState) {
  await a.writeConfig({ version: 3, bots: [wx] });
  await a.writeState({ version: 3, bots: state ? { wx: state } : {} });
}

function polledBot(provider: "telegram" | "weixin") {
  return { ...bot("poll", provider), providerUserId: provider === "telegram" ? "17" : "account" };
}

function polledMessage(h: ReturnType<typeof host>, config: BotConfig, id: number, text = "输入") {
  return h.service.handleProviderCallbackResponse(
    config.provider,
    config.provider === "weixin"
      ? {
          botId: config.id,
          messages: [{ id: String(id), from: member, text, context_token: "fixture" }],
        }
      : {
          botId: config.id,
          update: {
            update_id: id,
            message: { message_id: id, from: { id: 17 }, chat: { type: "private", id: 17 }, text },
          },
        },
  );
}

// 使用真实轮询状态机和服务回调，只替换获取批次的 HTTP，下一轮请求由 dispose 中止。
async function pollBatch(
  h: ReturnType<typeof host>,
  config: BotConfig,
  ids: number[],
  batch?: {
    text?: string;
    texts?: string[];
    buf?: string;
    missingId?: boolean;
    firstUpdate?: number;
    release?: () => void;
  },
) {
  const telegram = config.provider === "telegram";
  const original = globalThis.fetch;
  let requests = 0;
  const secondRequest = Promise.withResolvers<void | Error>();
  const payload = telegram
    ? {
        ok: true,
        result: ids.map((id, index) => ({
          update_id: batch?.firstUpdate === undefined ? id : batch.firstUpdate + index,
          message: {
            message_id: batch?.missingId ? undefined : id,
            from: { id: 17 },
            chat: { type: "private", id: 17 },
            text: batch?.texts?.[index] ?? batch?.text ?? "输入" + id,
          },
        })),
      }
    : {
        ret: 0,
        get_updates_buf: batch?.buf ?? "next",
        msgs: ids.map((id, index) => ({
          message_id: batch?.missingId ? undefined : id,
          from_user_id: member,
          message_type: 1,
          context_token: "fixture",
          item_list: [
            { type: 1, text_item: { text: batch?.texts?.[index] ?? batch?.text ?? "输入" + id } },
          ],
        })),
      };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!/\/getupdates$/iu.test(url)) return original(url, init);
    if (++requests === 1) return Response.json(payload);
    if (requests === 2) secondRequest.resolve();
    return new Promise<Response>((_, reject) => {
      const abort = () => reject(new Error("stopped"));
      if (init.signal?.aborted) abort();
      else init.signal!.addEventListener("abort", abort, { once: true });
    });
  });
  const sink = (telegram ? h.cursor : h.weixin).statusSink;
  const statusSink: typeof sink = {
    ...sink,
    setRuntimeStatus(info) {
      sink.setRuntimeStatus(info);
      // 写入失败后也会重试。只让等待正常下一轮的用例失败，保留刻意中断的回调测试。
      if (info.botId === config.id && info.status === "error")
        secondRequest.resolve(new Error(info.message ?? "轮询失败"));
    },
  };
  const runtime = telegram
    ? createTelegramChannelRuntime({ ...h.cursor, statusSink, runBackgroundTasks: true })
    : createWeixinChannelRuntime({ ...h.weixin, statusSink, runBackgroundTasks: true });
  // 轮询器要等正在处理的回调退出。超时也要先放行测试暂停的回调，再与正常收尾共用一次释放。
  let stopping: Promise<void> | undefined;
  const dispose = () => (stopping ??= stop());
  async function stop() {
    batch?.release?.();
    await runtime.dispose();
    activePolls.delete(dispose);
  }
  activePolls.add(dispose);
  await runtime.refresh();
  return {
    dispose,
    requests: () => requests,
    // OW-P110、OW-P115：游标落盘可能超过一秒，直接等下一次实际请求，保留各场景的次数断言。
    async waitForSecondRequest() {
      const error = await secondRequest.promise;
      if (error) throw error;
    },
  };
}

async function runPollBatch(...args: Parameters<typeof pollBatch>) {
  const poll = await pollBatch(...args);
  try {
    await poll.waitForSecondRequest();
  } finally {
    await poll.dispose();
  }
  // 第二次请求只表示已进入下一轮。停下后再数，避免漏掉并发发出的第三次请求。
  expect(poll.requests()).toBe(2);
}

// OW-P110：只暂停真实回调中的异步读取，连接校验、Provider 解析和业务处理仍走各自入口。
function receivingHost(store = new Map<string, string>()) {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const pause = async () => {
    entered.resolve();
    await release.promise;
  };
  const settings = vi.fn(async () => ({ locale: "zh-CN" }));
  const h = host(a, store, undefined, undefined, settings);
  return { h, entered, release, pause, settings };
}

for (const provider of ["telegram", "weixin", "feishu", "lark"] as const) {
  it.each(["normal", "disabled", "reenabled", "config"] as const)(
    provider + " 收包后读取语言或配置时 %s",
    async (mode) => {
      const socket = provider === "feishu" || provider === "lark";
      const config = socket
        ? { ...bot("poll", provider), feishuAppId: "cli_0123456789abcdef" }
        : polledBot(provider);
      const state = existing(config);
      if (provider === "weixin")
        Object.assign(state, { privateRecipientId: member, weixinActivatedAt: 1 });
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: { poll: state } });
      const { h, settings, entered, release, pause } = receivingHost();
      const B = host(b);
      const channel = socket ? h.feishu : provider === "telegram" ? h.cursor : h.weixin;
      const dispatch = vi.spyOn(channel, "processProviderCallback");
      const read = a.readConfig.bind(a);
      // 回调入口暂停配置读取，覆盖把语言读取改到配置之后仍会留下的窗口。
      if (mode === "config")
        vi.spyOn(a, "readConfig").mockImplementation(async () => {
          if (dispatch.mock.calls.length) await pause();
          return read();
        });
      else
        settings.mockImplementationOnce(async () => {
          await pause();
          return { locale: "zh-CN" };
        });
      let runtime: { dispose(): Promise<void> };
      let nextPoll: Awaited<ReturnType<typeof pollBatch>> | undefined;
      let delivered: Promise<unknown> | undefined;
      if (socket) {
        const ready =
          Promise.withResolvers<
            Parameters<NonNullable<typeof h.feishu.startWebSocket>>[0]["onPayload"]
          >();
        const transport = createFeishuChannelRuntime({
          ...h.feishu,
          runBackgroundTasks: true,
          startWebSocket: async ({ onPayload }) => {
            ready.resolve(onPayload);
            return { close() {} };
          },
        });
        await transport.refresh();
        runtime = transport;
        const onPayload = await ready.promise;
        delivered = onPayload({
          botId: config.id,
          zcodeProvider: provider,
          event: {
            sender: { sender_type: "user", sender_id: { open_id: config.providerUserId } },
            message: {
              message_id: "201",
              message_type: "text",
              chat_type: "p2p",
              content: JSON.stringify({ text: "输入201" }),
            },
          },
        });
      } else {
        const poll = await pollBatch(h, config, [201], { release: release.resolve });
        runtime = poll;
        if (mode !== "disabled") nextPoll = poll;
      }
      try {
        await entered.promise;
        expect(dispatch).toHaveBeenCalledOnce();
        if (mode !== "normal") {
          const disabled = await B.service.saveBot({
            previous: config,
            bot: { ...config, enabled: false },
          });
          if (mode !== "disabled") {
            const enabled = await B.service.saveBot({
              previous: disabled,
              bot: { ...disabled, enabled: true },
            });
            expect(enabled.inboundGeneration).not.toBe(config.inboundGeneration);
          }
        }
        expect(h.task.sendPrompt).not.toHaveBeenCalled();
        release.resolve();
        await dispatch.mock.results[0]!.value;
        await delivered;
        if (nextPoll) await nextPoll.waitForSecondRequest();
      } finally {
        release.resolve();
        await runtime.dispose();
      }
      if (nextPoll) expect(nextPoll.requests()).toBe(2);
      expect(h.task.createTask).not.toHaveBeenCalled();
      expect(h.task.stopGeneration).not.toHaveBeenCalled();
      expect(h.task.sendPrompt.mock.calls.map(([p]) => [p.taskId, p.content])).toEqual(
        mode === "normal" ? [[state.activeTaskId, "输入201"]] : [],
      );
      const stored = (await b.readState()).bots.poll!;
      if (!socket) {
        expect(stored.telegramOffset).toBe(
          mode === "normal" && provider === "telegram" ? 202 : undefined,
        );
        expect(stored.weixinGetUpdatesBuf).toBe(
          mode === "normal" && provider === "weixin" ? "next" : undefined,
        );
      }
      if (mode !== "normal") {
        expect(writes).toHaveLength(0);
        expect(h.save).not.toHaveBeenCalled();
      }
      if (mode === "reenabled" || mode === "config") {
        await B.inbound(
          {
            ...actor(config),
            providerUserId: provider === "weixin" ? member : config.providerUserId!,
            providerMessageId: "202",
          },
          "fresh",
        );
        expect(B.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ taskId: state.activeTaskId, content: "fresh" }),
        );
      }
    },
  );
}
it.each(["locale", "catalog", "cycle"] as const)(
  "微信无项目收包后在 %s 换号或重启用，旧接收人不能激活新账号",
  async (stage) => {
    const config = polledBot("weixin");
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const store = new Map<string, string>();
    const { h, settings, entered, release, pause } = receivingHost(store);
    const B = host(b, store);
    h.readProjects.mockResolvedValue([]);
    B.readProjects.mockResolvedValue([]);
    if (stage === "locale")
      settings.mockImplementationOnce(async () => {
        await pause();
        return { locale: "zh-CN" };
      });
    else
      h.readProjects.mockImplementationOnce(async () => {
        await pause();
        return [];
      });
    const dispatch = vi.spyOn(h.weixin, "processProviderCallback");
    const poll = await pollBatch(h, config, [201], { release: release.resolve });
    try {
      await entered.promise;
      expect(dispatch).toHaveBeenCalledOnce();
      if (stage === "cycle") {
        const off = await B.service.saveBot({
          previous: config,
          bot: { ...config, enabled: false },
        });
        await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
      } else {
        const next = await B.service.saveBot({
          previous: config,
          bot: { ...config, providerUserId: "new-account" },
          credentialValue: "fixture-next",
        });
        expect(next.credentialRef).not.toBe(config.credentialRef);
      }
      expect((await B.service.getStatus()).botRuntime[0]?.weixinActivated).toBe(false);
      release.resolve();
      await dispatch.mock.results[0]!.value;
      await poll.waitForSecondRequest();
    } finally {
      await poll.dispose();
    }
    expect(poll.requests()).toBe(2);
    const old = (await b.readState()).polling?.poll;
    expect.soft(old?.privateRecipientId).toBeUndefined();
    expect.soft(old?.weixinGetUpdatesBuf).toBeUndefined();
    expect.soft((await B.service.getStatus()).botRuntime[0]?.weixinActivated).toBe(false);
    expect.soft(h.save).not.toHaveBeenCalled();
    expect.soft(writes).toHaveLength(0);
    const deliver = () =>
      B.service.handleProviderCallbackResponse("weixin", {
        botId: config.id,
        messages: [{ id: "201", from: "new-member", text: "hello", context_token: "fixture" }],
      });
    const first = await deliver();
    expect(first.replies).toHaveLength(1);
    expect(first.replies[0]?.text).toContain("已激活");
    expect((await b.readState()).polling?.poll?.privateRecipientId).toBe("new-member");
    expect((await B.service.getStatus()).botRuntime[0]?.weixinActivated).toBe(true);
    expect((await deliver()).replies).toEqual([]);
    expect(await B.service.getBotStates()).toEqual([]);
    expect(B.task.createTask).not.toHaveBeenCalled();
  },
);

it.each(["telegram", "weixin"] as const)(
  "%s 收包后已交工作台再停用重启，迟到接收确认不重做",
  async (provider) => {
    const { h, config } = await preparedPoll(provider);
    const B = host(b);
    const waiting = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    h.task.sendPrompt.mockImplementationOnce(async ({ traceId }) => {
      waiting.resolve();
      await resume.promise;
      return decision(traceId);
    });
    const channel = provider === "telegram" ? h.cursor : h.weixin;
    const dispatch = vi.spyOn(channel, "processProviderCallback");
    const poll = await pollBatch(h, config, [201], { release: resume.resolve });
    try {
      await waiting.promise;
      const off = await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
      await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
      resume.resolve();
      expect((await dispatch.mock.results[0]!.value).ok).toBe(true);
    } finally {
      await poll.dispose();
    }
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    expect(h.task.stopGeneration).not.toHaveBeenCalled();
    expect(B.task.stopGeneration).not.toHaveBeenCalled();
    const state = (await b.readState()).bots[config.id]!;
    expect(provider === "telegram" ? state.telegramOffset : state.weixinGetUpdatesBuf).toBe(
      provider === "telegram" ? 202 : "next",
    );
    expect((await polledMessage(B, config, 201, "输入201")).ok).toBe(true);
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
  },
);

// OW-P110：用真实 /new 或首条激活进入草稿。暂停模型读取和占位落盘，分别核对调用、消费和游标。
for (const provider of ["telegram", "weixin"] as const) {
  const stages = ["steady", "model", "reserved", ...(provider === "telegram" ? ["available"] : [])];
  it.each(stages)(provider + " 首发占位与消费 %s", async (stage) => {
    const config = polledBot(provider);
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a),
      B = host(b);
    const telegram = provider === "telegram";
    const cursor = (h: ReturnType<typeof host>) =>
      telegram
        ? h.cursor.readTelegramOffset(config.id)
        : h.weixin.readWeixinGetUpdatesBuf(config.id);
    const progress = async () => {
      const poll = (await b.readState()).polling?.[config.id];
      return {
        pending: Object.keys(poll?.pending ?? {}).length,
        consumed: poll?.consumed?.length ?? 0,
      };
    };
    if (stage === "available") A.readProjects.mockResolvedValue([]);
    await runPollBatch(A, config, [31], {
      text: telegram && stage !== "available" ? "/new" : "hello",
      buf: "c31",
    });
    const before = await progress();
    const initial = telegram ? 32 : "c31";
    expect(await cursor(A)).toBe(initial);
    expect(A.task.createTask).not.toHaveBeenCalled();
    expect(A.task.sendPrompt).not.toHaveBeenCalled();
    if (stage === "available") {
      expect((await a.readState()).bots[config.id]).toBeUndefined();
      A.readProjects.mockResolvedValue([A.project]);
    } else {
      const context = (await a.readState()).bots[config.id]!;
      expect(context.mode).toBe("draft");
      if (!telegram) expect(context.weixinActivatedAt).toBeTruthy();
    }
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const notices = writes.length;
    if (stage === "reserved") {
      const update = a.updateState.bind(a);
      vi.spyOn(a, "updateState").mockImplementation(async (...args) => {
        const next = await update(...args);
        if (Object.keys(next?.polling?.[config.id]?.pending ?? {}).length) {
          entered.resolve();
          await release.promise;
        }
        return next;
      });
    } else
      A.getView.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { preferredSelection: selection, effectiveSelection: selection, providers: [] };
      });
    const poll = await pollBatch(A, config, [32], { buf: "c32", release: release.resolve });
    try {
      await entered.promise;
      expect(await progress()).toEqual({ ...before, pending: stage === "reserved" ? 1 : 0 });
      expect(A.task.createTask).not.toHaveBeenCalled();
      if (stage === "reserved") {
        // 整份配置导入不持有单机器人的保存锁，可能恰在写入占位后使接收代次失效。
        await B.service.saveConfig({ version: 3, bots: [{ ...config, enabled: false }] });
        await B.service.saveConfig({ version: 3, bots: [config] });
      } else if (stage !== "steady") {
        const off = await B.service.saveBot({
          previous: config,
          bot: { ...config, enabled: false },
        });
        await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
      }
      release.resolve();
      await poll.waitForSecondRequest();
    } finally {
      await poll.dispose();
    }
    expect(poll.requests()).toBe(2);
    const count = stage === "steady" ? 1 : 0;
    expect(A.task.createTask).toHaveBeenCalledTimes(count);
    expect(A.task.sendPrompt).toHaveBeenCalledTimes(count);
    expect(writes).toHaveLength(notices);
    const expected = count ? (telegram ? 33 : "c32") : initial;
    expect.soft(await cursor(A)).toBe(expected);
    expect.soft(await progress()).toEqual({ pending: 0, consumed: before.consumed + count });
    await A.service.disposeAllAndWait();
    const restarted = host(new BotsRepo());
    expect.soft(await cursor(restarted)).toBe(expected);
    expect(restarted.task.sendPrompt).not.toHaveBeenCalled();
    // OW-P110：强制重拉同一条。已提交的不补提示，未派发的只提示重发，不把占位当成待查命令。
    const replay = await polledMessage(restarted, config, 32, "输入32");
    expect(replay.ok).toBe(true);
    expect(replay.replies).toHaveLength(count ? 0 : 1);
    if (!count) expect(replay.replies[0]?.text).toMatch(/停用.*重新发送/u);
    expect(restarted.task.createTask).not.toHaveBeenCalled();
    expect(restarted.task.sendPrompt).not.toHaveBeenCalled();
    await polledMessage(restarted, config, 33, "new-input");
    expect(restarted.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: "new-input" }),
    );
  });
}

it.each(["telegram", "weixin"] as const)(
  "%s 首发占位已进入任务服务，回查期间换代不释放原操作",
  async (provider) => {
    const { h, config, query } = await preparedPoll(provider);
    const B = host(b);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    h.task.sendPrompt.mockRejectedValueOnce(new Error("lost ack"));
    query.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return "unknown";
    });
    const poll = await pollBatch(h, config, [32], { release: release.resolve });
    try {
      await entered.promise;
      expect(h.task.sendPrompt).toHaveBeenCalledOnce();
      expect(Object.keys((await b.readState()).polling?.[config.id]?.pending ?? {})).toHaveLength(
        1,
      );
      const off = await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
      await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
      release.resolve();
      await poll.waitForSecondRequest();
    } finally {
      await poll.dispose();
    }
    expect(poll.requests()).toBe(2);
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ commandId: h.task.sendPrompt.mock.calls[0]![0].traceId }),
    );
    await h.service.disposeAllAndWait();
    const restart = host(new BotsRepo());
    await polledMessage(restart, config, 32, "输入32");
    expect(restart.task.createTask).not.toHaveBeenCalled();
    expect(restart.task.sendPrompt).not.toHaveBeenCalled();
  },
);

// OW-P111：轮询回调必须拿到接收结果，不能把启动后台 Promise 当作接收。
const decision = (commandId: string, status: CommandAck["status"] = "accepted"): CommandAck => ({
  commandId,
  status,
  revisionAtDecision: 1,
});
async function preparedPoll(provider: "telegram" | "weixin") {
  const config = polledBot(provider);
  const state = existing(config);
  if (provider === "weixin")
    Object.assign(state, { privateRecipientId: member, weixinActivatedAt: 1 });
  await a.writeConfig({ version: 3, bots: [config] });
  await a.writeState({ version: 3, bots: { poll: state } });
  const h = host(a);
  const query = vi.fn(
    async (_params: { taskId: string; commandId: string }): Promise<CommandAck | "unknown"> =>
      "unknown",
  );
  Object.assign(h.task, { queryBotInput: query });
  return { h, config, query, state };
}

// OW-P110：轮询防重占位已经落盘，任务服务仍未收到回答。对照已发出、仍在等待回执的情形。
for (const provider of ["telegram", "weixin"] as const) {
  for (const kind of ["审批", "问答"] as const) {
    it.each(["normal", "disabled", "cycle", "sent"] as const)(
      provider + " 轮询" + kind + "派发边界 %s",
      async (stage) => {
        const { h, config, state, query } = await preparedPoll(provider);
        const B = host(b);
        const telegram = provider === "telegram";
        const approve = kind === "审批";
        const text = approve ? "/permission 1" : "1";
        const request = approve ? "respondPermission" : "respondElicitation";
        const pending = approve
          ? { pendingPermissionOptions: [permission] }
          : {
              pendingElicitation: {
                taskId: state.activeTaskId!,
                runId: "run",
                requestId: "q",
                actorKey: [config.id, provider, telegram ? config.providerUserId : member].join(
                  "::",
                ),
                currentQuestionIndex: 0,
                questions: [
                  {
                    question: "如何处理",
                    header: "选择",
                    options: [{ value: "yes", label: "继续" }],
                  },
                ],
                answers: {},
              },
            };
        await a.updateContext(config.id, () => ({ ...state, ...pending }));
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        if (stage === "sent") {
          h.task[request].mockImplementationOnce(async () => {
            entered.resolve();
            await release.promise;
            return true;
          });
        } else {
          const update = a.updateState.bind(a);
          vi.spyOn(a, "updateState").mockImplementation(async (...args) => {
            const saved = await update(...args);
            if (Object.values(saved?.polling?.[config.id]?.pending ?? {}).includes("action")) {
              entered.resolve();
              await release.promise;
            }
            return saved;
          });
        }
        const dispatch = vi.spyOn(telegram ? h.cursor : h.weixin, "processProviderCallback");
        const poll = await pollBatch(h, config, [81], { text, release: release.resolve });
        const blocked = stage === "disabled" || stage === "cycle";
        try {
          await entered.promise;
          expect(h.task[request]).toHaveBeenCalledTimes(stage === "sent" ? 1 : 0);
          if (stage !== "normal") {
            const off = await B.service.saveBot({
              previous: config,
              bot: { ...config, enabled: false },
            });
            if (stage !== "disabled")
              await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
          }
          release.resolve();
          const result = await dispatch.mock.results[0]!.value;
          expect(h.task[request]).toHaveBeenCalledTimes(blocked ? 0 : 1);
          expect(result.ok).toBe(!blocked);
          if (stage === "normal") await poll.waitForSecondRequest();
        } finally {
          await poll.dispose();
        }
        if (stage === "normal") expect(poll.requests()).toBe(2);
        expect(query).not.toHaveBeenCalled();
        expect(h.task.stopGeneration).not.toHaveBeenCalled();
        const saved = await b.readState();
        const progress = saved.polling?.[config.id];
        expect(Object.keys(progress?.pending ?? {})).toHaveLength(0);
        expect(progress?.consumed?.length ?? 0).toBe(blocked ? 0 : 1);
        expect(progress?.interrupted?.length ?? 0).toBe(blocked ? 1 : 0);
        if (blocked) {
          expect(saved.bots.poll).toMatchObject(pending);
          expect(saved.bots.poll?.pendingPermissionOptions?.[0]?.handledAt).toBeUndefined();
          expect(saved.bots.poll?.pendingElicitation?.handledAt).toBeUndefined();
          expect(saved.bots.poll?.telegramOffset).toBeUndefined();
          expect(saved.bots.poll?.weixinGetUpdatesBuf).toBeUndefined();
          expect(writes).toHaveLength(0);
        }
        await h.service.disposeAllAndWait();
        if (stage === "disabled") {
          const off = (await b.readConfig()).bots[0]!;
          await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
        }
        const restart = host(new BotsRepo());
        const replay = await polledMessage(restart, config, 81, text);
        expect(replay.replies).toHaveLength(blocked ? 1 : 0);
        if (blocked) expect(replay.replies[0]?.text).toMatch(/停用.*重新发送/u);
        expect((await polledMessage(restart, config, 81, text)).replies).toHaveLength(0);
        expect(restart.task[request]).not.toHaveBeenCalled();
        if (blocked) {
          await polledMessage(restart, config, 82, text);
          expect(restart.task[request]).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              taskId: state.activeTaskId,
              requestId: approve ? "request" : "q",
            }),
          );
        }
      },
    );
  }
}

// OW-P110：两个服务共用文件仓。旧连接已收到整批，停用时仅第一条进入回调，新连接才能确认游标。
async function interruptBatch(
  provider: "telegram" | "weixin",
  ids: number[],
  options?: {
    missingId?: boolean;
    catalog?: boolean;
    disabled?: boolean;
    reSave?: { config: BotConfig; store: Map<string, string>; early: boolean };
  },
) {
  const config = options?.reSave?.config ?? polledBot(provider);
  const state = existing(config);
  if (provider === "weixin")
    Object.assign(state, { privateRecipientId: member, weixinActivatedAt: 1 });
  await a.writeConfig({ version: 3, bots: [config] });
  await a.writeState({ version: 3, bots: options?.catalog ? {} : { poll: state } });
  const { h, settings, entered, release, pause } = receivingHost(options?.reSave?.store);
  const B = host(b, options?.reSave?.store);
  if (options?.catalog)
    h.readProjects.mockImplementationOnce(async () => {
      await pause();
      return [];
    });
  else
    settings.mockImplementationOnce(async () => {
      await pause();
      return { locale: "zh-CN" };
    });
  const dispatch = vi.spyOn(
    provider === "telegram" ? h.cursor : h.weixin,
    "processProviderCallback",
  );
  const run = await pollBatch(h, config, ids, {
    text: "相同的输入",
    missingId: options?.missingId,
    release: release.resolve,
  });
  let enabled: BotConfig;
  try {
    await entered.promise;
    let off = await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
    const resave = () =>
      B.service.saveBot({ previous: off, bot: off, credentialValue: "fixture-original" });
    if (options?.reSave?.early) off = await resave();
    if (!options?.disabled)
      enabled = await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
    release.resolve();
    expect((await dispatch.mock.results[0]!.value).ok).toBe(false);
    if (options?.disabled) {
      await run.dispose();
      if (options?.reSave && !options.reSave.early) {
        off = await resave();
        off = await resave();
      }
      enabled = await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
    } else await run.waitForSecondRequest();
  } finally {
    await run.dispose();
  }
  if (!options?.disabled) expect(run.requests()).toBe(2);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(h.task.createTask).not.toHaveBeenCalled();
  expect(h.task.sendPrompt).not.toHaveBeenCalled();
  expect(writes).toHaveLength(0);
  expect(await B.cursor.readTelegramOffset(config.id)).toBeUndefined();
  expect(await B.weixin.readWeixinGetUpdatesBuf(config.id)).toBeUndefined();
  await h.service.disposeAllAndWait();
  return { B, config: enabled! };
}

for (const provider of ["telegram", "weixin"] as const) {
  it(provider + " 停用拦截后整批重投只提示一次，重建后新编号同文仍可提交", async () => {
    const { B, config } = await interruptBatch(provider, [201, 202]);
    const record = (await b.readState()).polling?.poll;
    expect(JSON.stringify(record ?? {})).not.toMatch(/相同的输入|fixture|account|ref-poll/u);
    expect
      .soft(record?.interrupted)
      .toEqual([
        expect.stringMatching(/^[a-f0-9]{64}$/u),
        expect.stringMatching(/^[a-f0-9]{64}$/u),
      ]);
    const repeat = (h: ReturnType<typeof host>, ids: number[]) =>
      runPollBatch(h, config, ids, { text: "相同的输入", buf: "after" });
    await repeat(B, [201, 202]);
    expect(B.task.createTask).not.toHaveBeenCalled();
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
    expect(writes).toHaveLength(2);
    for (const write of writes) expect(write.body).toMatch(/停用.*重新发送/u);
    expect(
      provider === "telegram"
        ? await B.cursor.readTelegramOffset(config.id)
        : await B.weixin.readWeixinGetUpdatesBuf(config.id),
    ).toBe(provider === "telegram" ? 203 : "after");
    await B.service.disposeAllAndWait();
    const restart = host(new BotsRepo());
    await repeat(restart, [201, 202, 203]);
    expect(writes).toHaveLength(2);
    expect(restart.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: "相同的输入", taskId: "old-poll" }),
    );
  });
  it(provider + " 停用拦截只针对同批未派发的后续消息，已接收的首条不提示", async () => {
    const { h, config } = await preparedPoll(provider);
    const B = host(b);
    h.task.sendPrompt.mockImplementationOnce(async ({ traceId }) => {
      const off = await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
      await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
      return decision(traceId);
    });
    await runPollBatch(h, config, [211, 212]);
    expect(h.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: "输入211" }),
    );
    expect(writes).toHaveLength(0);
    expect(await B.cursor.readTelegramOffset(config.id)).toBe(
      provider === "telegram" ? 212 : undefined,
    );
    expect(await B.weixin.readWeixinGetUpdatesBuf(config.id)).toBeUndefined();
    expect((await polledMessage(B, config, 211, "输入211")).replies).toEqual([]);
    const tail = await polledMessage(B, config, 212, "输入212");
    expect(tail.replies[0]?.text).toMatch(/停用.*重新发送/u);
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });
  it.each(["rejected", "unknown"] as const)(
    provider + " 停用拦截提示失败 %s 只按送达结果处理",
    async (failure) => {
      const { B, config } = await interruptBatch(provider, [205], { disabled: true });
      const original = globalThis.fetch;
      let attempts = 0;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (/\/sendmessage$/iu.test(url) && ++attempts === 1) {
          if (failure === "unknown") throw new Error("reply lost");
          return provider === "telegram"
            ? Response.json({ ok: false, error_code: 429 }, { status: 429 })
            : Response.json({ ret: -1 });
        }
        return original(url, init);
      });
      await expect(polledMessage(B, config, 205, "相同的输入")).rejects.toThrow();
      await B.service.disposeAllAndWait();
      const next = host(new BotsRepo());
      const reply = await polledMessage(next, config, 205, "相同的输入");
      expect(reply.replies).toHaveLength(failure === "rejected" ? 1 : 0);
      if (failure === "rejected") expect(reply.replies[0]?.text).toMatch(/停用.*重新发送/u);
      expect((await polledMessage(host(a), config, 205)).replies).toEqual([]);
      expect(attempts).toBe(failure === "rejected" ? 2 : 1);
      expect(B.task.sendPrompt).not.toHaveBeenCalled();
      expect(next.task.sendPrompt).not.toHaveBeenCalled();
    },
  );
  it(provider + " 停用拦截不以正文或游标认领无编号重投", async () => {
    const { B, config } = await interruptBatch(provider, [206], { missingId: true });
    await runPollBatch(B, config, [206], { text: "相同的输入", missingId: true });
    expect(B.task.sendPrompt).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(0);
  });
  it(provider + " 停用拦截发生在项目读取，重投不建会话、不激活", async () => {
    const { B, config } = await interruptBatch(provider, [207], { catalog: true });
    const reply = await polledMessage(B, config, 207, "相同的输入");
    expect(reply.replies[0]?.text).toMatch(/停用.*重新发送/u);
    expect((await b.readState()).bots.poll).toBeUndefined();
    expect((await b.readState()).polling?.poll?.privateRecipientId).toBeUndefined();
    expect(B.task.createTask).not.toHaveBeenCalled();
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
  });
}

// OW-P110：用旧键启动实际迁移，保留原始值。只有微信在构造请求时也去掉首尾空白。
it.each([
  ["weixin", "early"],
  ["weixin", "twice"],
  ["weixin", "internal"],
  ["telegram", "twice"],
] as const)("%s 旧键迁移空白 %s 按渠道有效值判断队列", async (provider, mode) => {
  const legacy = { ...polledBot(provider), credentialRef: "bot:poll:credential" };
  const raw = mode === "internal" ? "fixture- original" : "  fixture-original  ";
  const store = new Map([[legacy.credentialRef, raw]]);
  await a.writeConfig({ version: 3, bots: [legacy] });
  const init = host(a, store);
  const config = (await init.service.getConfig()).bots[0]!;
  expect(config.credentialRef).not.toBe(legacy.credentialRef);
  expect(store.get(config.credentialRef!) === raw).toBe(true);
  await init.service.disposeAllAndWait();
  const { B, config: enabled } = await interruptBatch(provider, [220], {
    disabled: true,
    reSave: { config, store, early: mode === "early" },
  });
  await B.service.disposeAllAndWait();
  const same = provider === "weixin" && mode !== "internal";
  expect.soft(enabled.credentialRef === config.credentialRef).toBe(same);
  expect.soft(store.get(enabled.credentialRef!) === (same ? raw : "fixture-original")).toBe(true);
  const next = host(new BotsRepo(), store);
  const replay = await polledMessage(next, enabled, 220, "相同的输入");
  expect(next.task.sendPrompt).toHaveBeenCalledTimes(same ? 0 : 1);
  if (same) expect(replay.replies[0]?.text).toMatch(/停用.*重新发送/u);
  else expect(replay.replies).toEqual([]);
  expect((await polledMessage(next, enabled, 220, "相同的输入")).replies).toEqual([]);
  // 真正换值的对照已执行第一条，等任务结束后再用新编号发送，避免命中运行中的输入限制。
  if (!same)
    Object.assign(next.task, { getTaskSnapshot: async () => ({ meta: { status: "completed" } }) });
  await polledMessage(next, enabled, 221, "相同的输入");
  expect(next.task.sendPrompt).toHaveBeenCalledTimes(same ? 1 : 2);
});

// OW-P110：原值重存不能换掉旧回调持有的队列身份，也不能抹去已提交的消费和待查证据。
for (const provider of ["telegram", "weixin"] as const) {
  it.each(["early", "twice"] as const)(
    provider + " 停用原值重存 %s 跨 Host 保留拦截并仅提示一次",
    async (mode) => {
      const store = new Map<string, string>();
      const init = host(a, store);
      const config = await init.service.saveBot({
        previous: null,
        bot: { ...polledBot(provider), credentialRef: undefined },
        credentialValue: "fixture-original",
      });
      await init.service.disposeAllAndWait();
      const { B, config: enabled } = await interruptBatch(provider, [212], {
        disabled: true,
        reSave: { config, store, early: mode === "early" },
      });
      await B.service.disposeAllAndWait();
      const state = await b.readState();
      expect.soft(state.polling?.poll?.interrupted).toHaveLength(1);
      expect(JSON.stringify(state.polling ?? {})).not.toContain("fixture-original");
      expect(enabled.inboundGeneration).not.toBe(config.inboundGeneration);
      const next = host(new BotsRepo(), store);
      await runPollBatch(next, enabled, [212], { text: "相同的输入" });
      expect(next.task.sendPrompt).not.toHaveBeenCalled();
      expect(next.task.createTask).not.toHaveBeenCalled();
      expect(writes).toHaveLength(1);
      expect(writes[0]?.body).toMatch(/停用.*重新发送/u);
      await next.service.disposeAllAndWait();
      const restart = host(new BotsRepo(), store);
      expect((await polledMessage(restart, enabled, 212, "相同的输入")).replies).toEqual([]);
      expect(restart.task.sendPrompt).not.toHaveBeenCalled();
      await polledMessage(restart, enabled, 213, "相同的输入");
      expect(restart.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: "相同的输入" }),
      );
    },
  );

  it.each(["consumed", "pending", "unknown", "disabled-consumed", "disabled-pending"] as const)(
    provider + " 原值重存 %s 不重做工作台输入",
    async (kind) => {
      const { h, config } = await preparedPoll(provider);
      const consumed = kind === "consumed" || kind === "disabled-consumed";
      const disabled = kind.startsWith("disabled-");
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      h.task.sendPrompt.mockImplementationOnce(async ({ traceId }) => {
        entered.resolve();
        if (!consumed) await release.promise;
        return decision(traceId);
      });
      const first = polledMessage(h, config, 215);
      try {
        await entered.promise;
        if (consumed) await first;
        const input = h.task.sendPrompt.mock.calls[0]![0];
        const before = (await a.readState()).polling?.poll;
        expect(consumed ? before?.consumed : Object.keys(before?.pending ?? {})).toHaveLength(1);
        const store = new Map<string, string>();
        const editor = host(b, store);
        const previous = disabled
          ? await editor.service.saveBot({ previous: config, bot: { ...config, enabled: false } })
          : config;
        const changed = await editor.service.saveBot({
          previous,
          bot: previous,
          credentialValue: "fixture",
        });
        const saved = disabled
          ? await editor.service.saveBot({ previous: changed, bot: { ...changed, enabled: true } })
          : changed;
        expect.soft((await b.readState()).polling?.poll).toEqual(before);
        await editor.service.disposeAllAndWait();
        const receiver = host(new BotsRepo(), store);
        const query = vi.fn(async () => (kind === "unknown" ? "unknown" : decision(input.traceId)));
        Object.assign(receiver.task, { queryBotInput: query });
        const replay = await polledMessage(receiver, saved, 215);
        expect(receiver.task.sendPrompt).not.toHaveBeenCalled();
        expect(receiver.task.createTask).not.toHaveBeenCalled();
        // 启停已经更换原绑定代次，不能借新绑定查询旧目标，更不能把旧请求当作新输入。
        if (consumed || disabled) expect(query).not.toHaveBeenCalled();
        else
          expect(query).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              taskId: input.taskId,
              commandId: input.traceId,
            }),
          );
        if (kind === "unknown" || kind === "disabled-pending")
          expect(replay.replies[0]?.text).toContain("无法确认");
        else expect(replay.replies).toHaveLength(0);
      } finally {
        release.resolve();
        await first;
      }
    },
  );

  it(provider + " 原值重存仍撤销旧绑定码，实际换人或找不到旧凭据时不保留队列", async () => {
    const { h, config } = await preparedPoll(provider);
    await polledMessage(h, config, 216);
    const grant = await a.prepareBindCode(config.id);
    const current = await host(b).service.saveBot({
      previous: config,
      bot: config,
      credentialValue: "fixture",
    });
    expect((await a.prepareBindCode(config.id)).generation).not.toBe(grant.generation);
    expect(await a.commitBinding(config.id, grant, (_, bot) => bot)).toBeUndefined();
    expect.soft((await b.readState()).polling?.poll?.consumed).toHaveLength(1);
    const other = host(b, new Map(), undefined, undefined, undefined, async () => null);
    const replaced = await other.service.saveBot({
      previous: current,
      bot: current,
      credentialValue: "fixture",
    });
    expect(replaced.credentialRef).not.toBe(current.credentialRef);
    expect((await a.readState()).polling?.poll).toBeUndefined();
    await polledMessage(other, replaced, 217);
    expect((await a.readState()).polling?.poll?.consumed).toHaveLength(1);
    await other.service.saveBot({
      previous: replaced,
      bot: { ...replaced, providerUserId: undefined },
    });
    expect((await a.readState()).polling?.poll).toBeUndefined();
  });
}

it.each(["decrypt", "read", "recipient"] as const)(
  "原值重存 %s 区分不可解密、暂时失败与明确换人",
  async (mode) => {
    const { h, config } = await preparedPoll("telegram");
    await polledMessage(h, config, 219);
    const before = (await b.readState()).polling?.poll;
    const store = new Map<string, string>();
    const editor = host(b, store, undefined, undefined, undefined, async (key) => {
      if (key !== config.credentialRef) return store.get(key) ?? null;
      if (mode === "read") throw new Error("synthetic read failed");
      if (mode === "decrypt")
        throw Object.assign(new Error("synthetic decrypt failed"), {
          code: "ZCODE_CREDENTIAL_DECRYPT_FAILED",
        });
      return "fixture";
    });
    const saving = editor.service.saveBot({
      previous: config,
      bot: mode === "recipient" ? { ...config, providerUserId: "18" } : config,
      credentialValue: "fixture",
    });
    if (mode === "read") {
      await expect(saving).rejects.toThrow(/read failed/);
      expect((await b.readState()).polling?.poll).toEqual(before);
      expect((await b.readConfig()).bots[0]?.credentialRef).toBe(config.credentialRef);
      expect(editor.save).not.toHaveBeenCalled();
    } else {
      expect((await saving).credentialRef).not.toBe(config.credentialRef);
      expect((await a.readState()).polling?.poll).toBeUndefined();
    }
  },
);

it.each(["replace", "close"] as const)(
  "原值重存比较不持有机器人锁，%s 后不能套用旧结果",
  async (mode) => {
    const { config } = await preparedPoll("telegram");
    const store = new Map<string, string>();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const first = host(a, store, undefined, undefined, undefined, async (key) => {
      if (key !== config.credentialRef) return store.get(key) ?? null;
      entered.resolve();
      await release.promise;
      return "fixture";
    });
    const lock = vi.spyOn(a, "withBotMutation");
    const saving = first.service.saveBot({
      previous: config,
      bot: config,
      credentialValue: "fixture",
    });
    try {
      expect(await Promise.race([entered.promise.then(() => true), saving.then(() => false)])).toBe(
        true,
      );
      expect(lock).not.toHaveBeenCalled();
      if (mode === "close") {
        await first.service.disposeAllAndWait();
        release.resolve();
        await expect(saving).rejects.toThrow();
        expect(lock).not.toHaveBeenCalled();
        expect((await b.readConfig()).bots[0]?.credentialRef).toBe(config.credentialRef);
        expect(first.save).not.toHaveBeenCalled();
        return;
      }
      const second = await host(b, store).service.saveBot({
        previous: config,
        bot: config,
        credentialValue: "other-fixture",
      });
      release.resolve();
      await expect(saving).rejects.toThrow(/changed/i);
      expect((await a.readConfig()).bots[0]?.credentialRef).toBe(second.credentialRef);
      expect(store.size).toBe(1);
    } finally {
      release.resolve();
      await saving.catch(() => undefined);
    }
  },
);

// OW-P110：真实轮询已核实整批，停在当前回复的 HTTP 请求内。等待另一个 Host 完成配置保存后再给出渠道结果。
async function holdPollingReply(
  h: ReturnType<typeof host>,
  config: BotConfig,
  texts: string[],
  replyIndex: number,
  result: "ok" | "reject" | "lost",
  change: () => Promise<void>,
) {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = globalThis.fetch;
  let replies = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (/\/sendmessage$/iu.test(url) && ++replies === replyIndex) {
      entered.resolve();
      await release.promise;
      if (result === "lost") throw new Error("synthetic reply lost");
      if (result === "reject")
        return config.provider === "telegram"
          ? Response.json({ ok: false, error_code: 429 }, { status: 429 })
          : Response.json({ ret: -1 });
    }
    return original(url, init);
  });
  const channel = config.provider === "telegram" ? h.cursor : h.weixin;
  const dispatch = vi.spyOn(channel, "processProviderCallback");
  const poll = await pollBatch(
    h,
    config,
    texts.map((_, i) => 31 + i),
    { texts, release: release.resolve },
  );
  try {
    await entered.promise;
    await change();
    release.resolve();
    const callback = dispatch.mock.results.at(-1)!.value;
    if (result === "ok") expect((await callback).ok).toBe(true);
    else await expect(callback).rejects.toThrow();
  } finally {
    await poll.dispose();
  }
  expect(h.task.sendPrompt).not.toHaveBeenCalled();
  await h.service.disposeAllAndWait();
}

for (const provider of ["telegram", "weixin"] as const) {
  for (const result of ["reject", "lost"] as const) {
    it.each(["help", "notice", "steady"] as const)(
      provider + " 批次交接 %s 回复 " + result + " 时区分停用与普通重试",
      async (kind) => {
        const { h, config } =
          kind === "notice"
            ? await interruptBatch(provider, [31]).then(({ B, config }) => ({ h: B, config }))
            : await preparedPoll(provider);
        const other = host(new BotsRepo());
        const head = kind === "notice" ? "相同的输入" : "/help";
        await holdPollingReply(h, config, [head, "后续"], 1, result, async () => {
          if (kind !== "steady")
            await other.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
        });
        const saved = (await b.readConfig()).bots[0]!;
        if (!saved.enabled)
          await other.service.saveBot({ previous: saved, bot: { ...saved, enabled: true } });
        const restart = host(new BotsRepo());
        expect(await restart.cursor.readTelegramOffset(config.id)).toBeUndefined();
        expect(await restart.weixin.readWeixinGetUpdatesBuf(config.id)).toBeUndefined();
        const first = await polledMessage(restart, config, 31, head);
        if (kind === "notice") {
          expect(first.replies).toHaveLength(result === "reject" ? 1 : 0);
          if (result === "reject") expect(first.replies[0]?.text).toMatch(/停用.*重新发送/u);
        } else {
          expect(first.replies).toHaveLength(1);
          expect(first.replies[0]?.text).not.toContain("停用");
        }
        const tail = await polledMessage(restart, config, 32, "后续");
        if (kind === "steady") expect(tail.replies).toEqual([]);
        else expect(tail.replies[0]?.text).toMatch(/停用.*重新发送/u);
        expect(restart.task.sendPrompt).toHaveBeenCalledTimes(kind === "steady" ? 1 : 0);
        await restart.service.disposeAllAndWait();
        const next = host(new BotsRepo());
        expect((await polledMessage(next, config, 32, "后续")).replies).toEqual([]);
        expect(next.task.sendPrompt).not.toHaveBeenCalled();
        await polledMessage(next, config, 33, "后续");
        expect(next.task.sendPrompt).toHaveBeenCalledOnce();
      },
    );
  }
}

it("Telegram 批次交接写游标失败，首条已接收，只有第二条提示重发", async () => {
  const { h, config } = await preparedPoll("telegram");
  const B = host(b);
  const writing = Promise.withResolvers<void>();
  vi.spyOn(h.cursor, "writeTelegramOffset").mockImplementationOnce(async () => {
    await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
    writing.resolve();
    throw new Error("synthetic offset failure");
  });
  const poll = await pollBatch(h, config, [31, 32]);
  try {
    await writing.promise;
  } finally {
    await poll.dispose();
  }
  expect(h.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ content: "输入31" }),
  );
  expect(await B.cursor.readTelegramOffset(config.id)).toBeUndefined();
  const off = (await b.readConfig()).bots[0]!;
  const enabled = await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
  expect((await polledMessage(B, enabled, 31, "输入31")).replies).toEqual([]);
  expect((await polledMessage(B, enabled, 32, "输入32")).replies[0]?.text).toMatch(
    /停用.*重新发送/u,
  );
  expect(B.task.sendPrompt).not.toHaveBeenCalled();
});

// OW-P116：成功回复未送达时绑定已经生效。重投的失效码不能证明当前聊天还没绑定。
for (const locale of ["zh-CN", "en-US"] as const) {
  it.each(["reject", "lost", "invalid"] as const)(
    "OW-P116 " + locale + " 绑定回执 %s 时先核对状态再决定是否生成新码",
    async (result) => {
      const config = { ...polledBot("telegram"), providerUserId: undefined };
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: {} });
      const settings = async () => ({ locale });
      let command = "/bind invalid";
      if (result !== "invalid") {
        const first = host(a, undefined, undefined, undefined, settings);
        const grant = await first.service.createBindCode({ botId: config.id });
        command = "/bind " + grant.code;
        await holdPollingReply(first, config, [command], 1, result, async () => {
          expect((await b.readConfig()).bots[0]?.providerUserId).toBe("17");
        });
      }
      const before = (await b.readConfig()).bots[0]!;
      const next = host(b, undefined, undefined, undefined, settings);
      const reply = await polledMessage(next, before, 31, command);
      expect(reply.ok).toBe(true);
      expect(reply.replies).toHaveLength(1);
      const text = reply.replies[0]!.text;
      expect(text).toContain("OpenZWork");
      expect(text).toMatch(
        locale === "zh-CN"
          ? /无效.*绑定状态.*还没绑定.*生成/u
          : /invalid.*binding status.*only if.*not yet bound/iu,
      );
      expect((await b.readConfig()).bots[0]).toEqual(before);
      expect(next.task.sendPrompt).not.toHaveBeenCalled();
    },
  );
}

it.each(["help", "bind", "reject", "lost", "invalid", "replace", "rotate"] as const)(
  "Telegram 批次交接首次绑定 %s 只沿用本次实际确认的接收人",
  async (mode) => {
    const config = { ...polledBot("telegram"), providerUserId: undefined };
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a),
      B = host(b);
    const grant = await A.service.createBindCode({ botId: config.id, allowedWorkspaces: ["*"] });
    const binding = mode === "invalid" ? "/bind invalid" : "/bind " + grant.code;
    const texts = mode === "help" ? [binding, "/help", "后续"] : [binding, "后续"];
    const result = mode === "reject" || mode === "lost" ? mode : "ok";
    await holdPollingReply(A, config, texts, texts.length - 1, result, async () => {
      const saved = (await b.readConfig()).bots[0]!;
      expect(saved.providerUserId).toBe(mode === "invalid" ? undefined : "17");
      // 无效绑定遇到别处同名接收人、成功后又换人，都不应产生本批的本人证明。
      const edited =
        mode === "rotate"
          ? await B.service.saveBot({
              previous: saved,
              bot: saved,
              credentialValue: "fixture-next",
            })
          : mode === "invalid" || mode === "replace"
            ? await B.service.saveBot({
                previous: saved,
                bot: { ...saved, providerUserId: mode === "invalid" ? "17" : "18" },
              })
            : saved;
      await B.service.saveBot({ previous: edited, bot: { ...edited, enabled: false } });
    });
    const off = (await b.readConfig()).bots[0]!;
    const enabled = await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
    const restart = host(new BotsRepo());
    const id = 30 + texts.length;
    expect(await restart.cursor.readTelegramOffset(config.id)).toBe(
      result === "ok" && mode !== "rotate" ? id : undefined,
    );
    const same = mode !== "invalid" && mode !== "replace" && mode !== "rotate";
    expect((await b.readState()).polling?.poll?.interrupted ?? []).toHaveLength(same ? 1 : 0);
    if (!same) return;
    const tail = await polledMessage(restart, enabled, id, "后续");
    expect(tail.replies[0]?.text).toMatch(/停用.*重新发送/u);
    expect(restart.task.createTask).not.toHaveBeenCalled();
    expect(restart.task.sendPrompt).not.toHaveBeenCalled();
    await polledMessage(restart, enabled, id + 1, "后续");
    expect(restart.task.sendPrompt).toHaveBeenCalledOnce();
  },
);

it("微信停用拦截记录不能提示另一接收人，换账号后原编号可正常激活", async () => {
  const { B, config } = await interruptBatch("weixin", [208]);
  const other = await B.service.handleProviderCallbackResponse("weixin", {
    botId: config.id,
    messages: [{ id: "208", from: "other", text: "相同的输入", context_token: "fixture" }],
  });
  expect(other.replies).toEqual([]);
  expect(writes).toHaveLength(0);
  await B.service.saveBot({
    previous: config,
    bot: { ...config, providerUserId: "replacement" },
    credentialValue: "fixture-next",
  });
  // 按设置页解绑流程重置原任务，否则已有任务沿用旧会话的激活约定。
  await B.service.resetBotState(config.id);
  expect((await b.readState()).polling?.poll).toBeUndefined();
  const fresh = await polledMessage(B, config, 208, "相同的输入");
  expect(fresh.replies[0]?.text).toContain("已激活");
  expect(B.task.sendPrompt).not.toHaveBeenCalled();
});

for (const provider of ["telegram", "weixin"] as const) {
  it(provider + " 接收回执返回前不推进轮询游标，接收后不等整轮结束", async () => {
    const { h, config } = await preparedPoll(provider);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    h.task.sendPrompt.mockImplementationOnce(async (p) => {
      entered.resolve();
      await release.promise;
      return decision(p.traceId);
    });
    const poll = await pollBatch(h, config, [61], { release: release.resolve });
    try {
      await entered.promise;
      const read = () =>
        provider === "telegram"
          ? h.cursor.readTelegramOffset(config.id)
          : h.weixin.readWeixinGetUpdatesBuf(config.id);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await read()).toBeUndefined();
      expect(poll.requests()).toBe(1);
      release.resolve();
      await poll.waitForSecondRequest();
      expect(await read()).toBe(provider === "telegram" ? 62 : "next");
      expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    } finally {
      await poll.dispose();
    }
    expect(poll.requests()).toBe(2);
  });

  it.each([
    "accepted",
    "duplicate",
    "rejected",
    "discarded",
    "unknown",
    "unavailable",
    "mismatch",
    "twice",
    "disabled",
  ] as const)(provider + " 结果未知回查 %s，重启重投不重复提交", async (kind) => {
    const { h, config, query, state } = await preparedPoll(provider);
    h.task.sendPrompt.mockRejectedValueOnce(new Error("lost ack"));
    if (kind === "twice") h.task.sendPrompt.mockRejectedValueOnce(new Error("lost again"));
    else h.task.sendPrompt.mockImplementationOnce(async (p) => decision(p.traceId));
    query.mockImplementation(async ({ commandId }) => {
      if (kind === "disabled") {
        await host(b).service.saveConfig({ version: 3, bots: [{ ...config, enabled: false }] });
        return "unknown";
      }
      if (kind === "twice" || kind === "unknown") return "unknown";
      if (kind === "unavailable")
        return { ...decision(commandId, "failed"), reasonCode: "fault.command.queryUnavailable" };
      if (kind === "mismatch") return decision("not-this-command");
      if (kind === "discarded")
        return {
          ...decision(commandId, "failed"),
          reasonCode: "fault.command.inputDiscardedOnRestart",
        };
      return decision(commandId, kind);
    });
    const received = await polledMessage(h, config, 71);
    const calls = h.task.sendPrompt.mock.calls;
    expect(query).toHaveBeenCalledTimes(kind === "twice" ? 2 : 1);
    expect(query.mock.calls[0]![0]).toMatchObject({
      taskId: state.activeTaskId,
      commandId: calls[0]![0].traceId,
      workspacePath,
    });
    expect(h.task.sendPrompt).toHaveBeenCalledTimes(kind === "unknown" || kind === "twice" ? 2 : 1);
    if (calls.length === 2) expect(calls[1]![0]).toEqual(calls[0]![0]);
    expect(h.task.createTask).not.toHaveBeenCalled();
    expect(received.ok).toBe(true);
    if (["twice", "unavailable", "mismatch"].includes(kind))
      expect(received.replies[0]?.text).toContain("无法确认");
    else if (["rejected", "discarded"].includes(kind))
      expect(received.replies[0]?.text).toContain("未接收");
    else expect(received.replies).toHaveLength(0);
    if (kind === "disabled") return;
    await h.service.disposeAllAndWait();
    const B = host(b);
    expect((await polledMessage(B, config, 71)).replies).toHaveLength(0);
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
    expect(B.task.createTask).not.toHaveBeenCalled();
  });

  it(provider + " 回查期间同条重投不提前确认，新消息使用新编号", async () => {
    const { h, config, query } = await preparedPoll(provider);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    h.task.sendPrompt.mockRejectedValueOnce(new Error("lost"));
    query.mockImplementationOnce(async ({ commandId }) => {
      entered.resolve();
      await release.promise;
      return decision(commandId, "rejected");
    });
    const original = polledMessage(h, config, 81);
    await entered.promise;
    try {
      expect((await polledMessage(h, config, 81)).ok).toBe(false);
      expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await original;
    }
    await polledMessage(h, config, 82);
    const calls = h.task.sendPrompt.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0].traceId).not.toBe(calls[0]![0].traceId);
  });
  it(provider + " 接收确认后重启、切任务与旧编号重投不重建任务", async () => {
    const { h, config, state, query } = await preparedPoll(provider);
    await a.updateContext(config.id, () => ({
      ...state,
      mode: "draft",
      activeTaskId: null,
      draftOptions: { provider: "glm" },
    }));
    h.task.sendPrompt
      .mockRejectedValueOnce(new Error("lost"))
      .mockImplementationOnce(async (p) => decision(p.traceId));
    const received = await polledMessage(h, config, 83);
    expect(received.ok).toBe(true);
    expect(h.task.createTask).toHaveBeenCalledOnce();
    expect(h.task.sendPrompt).toHaveBeenCalledTimes(2);
    expect(h.task.sendPrompt.mock.calls[1]).toEqual(h.task.sendPrompt.mock.calls[0]);
    expect(query).toHaveBeenCalledOnce();
    await h.service.disposeAllAndWait();
    const B = host(b);
    await B.inbound(
      { ...actor(config), providerUserId: provider === "weixin" ? member : config.providerUserId },
      "/new",
    );
    expect((await b.readState()).bots[config.id]!.activeTaskId).toBeNull();
    expect((await polledMessage(B, config, 83)).replies).toHaveLength(0);
    expect(B.task.createTask).not.toHaveBeenCalled();
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
  });
  it(provider + " 明确拒绝不重试也不当成未决", async () => {
    const { h, config, query } = await preparedPoll(provider);
    h.task.sendPrompt.mockImplementationOnce(async (p) => {
      throw Object.assign(new Error("rejected"), {
        code: "ZCODE_V4_COMMAND_REJECTED",
        ack: decision(p.traceId, "rejected"),
      });
    });
    const result = await polledMessage(h, config, 72);
    expect(result.replies[0]?.text).toContain("未接收");
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
  });
  it(provider + " 未确认创建任务时不再创建第二个任务", async () => {
    const { h, config, state } = await preparedPoll(provider);
    await a.updateContext(config.id, () => ({
      ...state,
      mode: "draft",
      activeTaskId: null,
      draftOptions: { provider: "glm" },
    }));
    h.task.createTask.mockRejectedValueOnce(new Error("create response lost"));
    const result = await polledMessage(h, config, 73);
    expect(result.ok).toBe(true);
    expect(result.replies[0]?.text).toContain("无法确认");
    await h.service.disposeAllAndWait();
    const B = host(b);
    await polledMessage(B, config, 73);
    expect(B.task.createTask).not.toHaveBeenCalled();
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
  });
  it(provider + " 无稳定消息编号时只查询本次命令，不自动补交", async () => {
    const { h, config, query } = await preparedPoll(provider);
    h.task.sendPrompt.mockRejectedValueOnce(new Error("missing ack"));
    const result = await h.inbound(
      { ...actor(config), providerUserId: provider === "weixin" ? member : config.providerUserId },
      "输入",
    );
    expect(result[0]?.text).toContain("无法确认");
    expect(query).toHaveBeenCalledOnce();
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
  });
  it(provider + " 旧附件入口失败时不套用文本重试", async () => {
    const { h, config, query } = await preparedPoll(provider);
    h.task.sendPrompt.mockRejectedValueOnce(new Error("missing ack"));
    const result = await h.service.handleInboundMessage({
      botId: config.id,
      actor: {
        ...actor(config),
        providerUserId: provider === "weixin" ? member : config.providerUserId,
        providerMessageId: "file",
      },
      text: "图片",
      attachments: [
        {
          id: "one",
          kind: "image",
          filename: "one.png",
          mimeType: "image/png",
          dataBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xkAAAAASUVORK5CYII=",
        },
      ],
    });
    expect(result[0]?.text).toContain("无法确认");
    expect(query).not.toHaveBeenCalled();
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
  });
}

it("回查接口使用 V4 文本原命令和任务工作区，拒绝错配，不把附件当文本", async () => {
  const target = { taskId: "task", workspacePath, workspaceIdentity: "fixture-key" };
  const commandId = "bot-input-synthetic";
  const key = { sessionId: target.taskId, commandId };
  const send = vi.fn(async () => decision(commandId));
  const legacy = vi.fn(async () => ({}));
  const query = vi.fn(async () => ({ results: [{ key, result: decision(commandId) }] }));
  const event = () => ({ dispose() {} });
  const adapter = createZCodeTaskServiceAdapter({
    zcodeAgentService: {
      sendConversationCommandV4: send,
      queryConversationCommandsV4: query,
      sendPrompt: legacy,
      disposeAll: vi.fn(),
    },
    taskIndexRepo: { close: vi.fn() },
    taskIndexSyncer: {
      onSessionReadyEvent: event,
      onSessionTerminalEvent: event,
      ensureSessionSubscription: vi.fn(),
      disposeAll: vi.fn(),
    },
  } as never);
  try {
    adapter.onDynamicTaskEvent({ ...target, deliveryKind: "bot-channel-continuous" });
    const sendParams = { taskId: target.taskId, traceId: commandId, content: "测试" };
    await adapter.sendPrompt(sendParams);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceIdentity: target.workspaceIdentity,
        envelope: expect.objectContaining({ ...key, type: "sendText" }),
      }),
    );
    expect(await adapter.queryBotInput!({ ...target, commandId })).toEqual(decision(commandId));
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIdentity: target.workspaceIdentity, commands: [key] }),
    );
    await expect(
      adapter.queryBotInput!({ ...target, commandId, workspaceIdentity: "different" }),
    ).rejects.toThrow();
    expect(query).toHaveBeenCalledOnce();
    query.mockResolvedValueOnce({
      results: [{ key: { ...key, sessionId: "other" }, result: decision(commandId) }],
    });
    await expect(adapter.queryBotInput!({ ...target, commandId })).rejects.toThrow();
    await adapter.sendPrompt({
      ...sendParams,
      traceId: "attachment",
      attachments: [{ kind: "image", mimeType: "image/png", dataBase64: "AA==" } as never],
    });
    expect(legacy).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    (adapter as unknown as { disposeAll(): void }).disposeAll();
  }
});

for (const provider of ["telegram", "weixin"] as const) {
  it(provider + " 无查询能力只提醒本人，提示失败后重投不能重新提交", async () => {
    const { h, config } = await preparedPoll(provider);
    Object.assign(h.task, { queryBotInput: undefined });
    h.task.sendPrompt.mockRejectedValueOnce(new Error("lost"));
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (/\/sendmessage$/iu.test(url)) throw new Error("synthetic unavailable");
      return original(url, init);
    });
    await expect(polledMessage(h, config, 75)).rejects.toThrow();
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    await h.service.disposeAllAndWait();
    vi.stubGlobal("fetch", original);
    const B = host(b);
    const recovered = await polledMessage(B, config, 75);
    expect(recovered.ok).toBe(true);
    expect(recovered.replies[0]?.text).toContain("无法确认");
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
    expect(B.task.createTask).not.toHaveBeenCalled();
  });

  it.each(["accepted", "unknown", "switched"] as const)(
    provider + " 跨重启回查 %s 不重新建任务或提交",
    async (kind) => {
      const { h, config, state } = await preparedPoll(provider);
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      h.task.sendPrompt.mockImplementationOnce(async (params) => {
        entered.resolve();
        await release.promise;
        return decision(params.traceId);
      });
      const pending = polledMessage(h, config, 76);
      await entered.promise;
      const first = h.task.sendPrompt.mock.calls[0]![0];
      try {
        const image = await a.readState();
        expect(JSON.stringify(image.polling)).not.toMatch(/输入|fixture|account/);
        const B = host(b);
        if (kind === "switched")
          await b.updateContext(config.id, () => ({ ...state, activeTaskId: "another" }));
        const query = vi.fn(async () =>
          kind === "accepted" ? decision(first.traceId) : "unknown",
        );
        Object.assign(B.task, { queryBotInput: query });
        const result = await polledMessage(B, config, 76);
        if (kind === "switched") expect(query).not.toHaveBeenCalled();
        else
          expect(query).toHaveBeenCalledWith(
            expect.objectContaining({ commandId: first.traceId, taskId: first.taskId }),
          );
        if (kind === "accepted") expect(result.replies).toHaveLength(0);
        else expect(result.replies[0]?.text).toContain("无法确认");
        expect(B.task.createTask).not.toHaveBeenCalled();
        expect(B.task.sendPrompt).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await pending;
      }
    },
  );
  it(provider + " 控制命令回执丢失不重做副作用", async () => {
    const { h, config, query } = await preparedPoll(provider);
    h.task.stopGeneration.mockRejectedValueOnce(new Error("lost"));
    const result = await polledMessage(h, config, 77, "/stop");
    expect(result.replies[0]?.text).toContain("无法确认");
    expect(h.task.stopGeneration).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
    await h.service.disposeAllAndWait();
    const B = host(b);
    await polledMessage(B, config, 77, "/stop");
    expect(B.task.stopGeneration).not.toHaveBeenCalled();
  });
}

// OW-P111：让真实任务适配器在原命令回查中途加载另一工作区的历史同号任务。
for (const provider of ["telegram", "weixin"] as const) {
  it.each(["other", "same", "identity"] as const)(
    provider + " 同号任务回查期间切换 %s",
    async (kind) => {
      const { h, config, state } = await preparedPoll(provider);
      const first = {
        taskId: state.activeTaskId!,
        workspacePath,
        deliveryKind: "bot-channel-continuous" as const,
      };
      const send = vi.fn(async ({ envelope }) => decision(envelope.commandId));
      send.mockRejectedValueOnce(new Error("lost"));
      const event = () => ({ dispose() {} });
      const query = vi.fn(async ({ commands: [key] }) => {
        adapter.onDynamicTaskEvent({
          ...first,
          taskId: kind === "other" ? "another" : first.taskId,
          workspacePath: kind === "identity" ? workspacePath : "/second",
          workspaceIdentity: kind === "identity" ? "different" : undefined,
        });
        return { results: [{ key, result: "unknown" }] };
      });
      const adapter = createZCodeTaskServiceAdapter({
        zcodeAgentService: {
          sendConversationCommandV4: send,
          queryConversationCommandsV4: query,
          disposeAll: vi.fn(),
        },
        taskIndexRepo: { close: vi.fn() },
        taskIndexSyncer: {
          onSessionReadyEvent: event,
          onSessionTerminalEvent: event,
          ensureSessionSubscription: vi.fn(),
          disposeAll: vi.fn(),
        },
      } as never);
      try {
        adapter.onDynamicTaskEvent(first);
        Object.assign(h.task, {
          sendPrompt: adapter.sendPrompt,
          queryBotInput: adapter.queryBotInput,
        });
        const result = await polledMessage(h, config, 88);
        expect(query).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledTimes(kind === "other" ? 2 : 1);
        const original = send.mock.calls[0]![0].envelope;
        for (const [request] of send.mock.calls) {
          expect(request).toMatchObject({
            workspacePath,
            envelope: { sessionId: first.taskId, commandId: original.commandId },
          });
          expect(request.workspaceIdentity).toBeUndefined();
        }
        if (kind !== "other") expect(result.replies[0]?.text).toContain("无法确认");
        else expect(result.replies).toEqual([]);
        await polledMessage(h, config, 88);
        expect(send).toHaveBeenCalledTimes(kind === "other" ? 2 : 1);
      } finally {
        (adapter as unknown as { disposeAll(): void }).disposeAll();
      }
    },
  );
}

// OW-P111：轮询中断后重开，第二次从同一游标返回更大的批次。失败提示可以补发，任务不能重做。
it.each(["text", "flat", "image", "same", "insert"] as const)(
  "微信匿名输入重拉 %s",
  async (kind) => {
    const { h, config, query } = await preparedPoll("weixin");
    const original = globalThis.fetch;
    const input = {
      botId: config.id,
      actor: { ...actor(config), providerUserId: member, providerContextToken: "fixture" },
      text: "A",
      ...(kind === "image"
        ? {
            attachments: [
              {
                id: "one",
                kind: "image" as const,
                filename: "one.png",
                mimeType: "image/png",
                dataBase64:
                  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xkAAAAASUVORK5CYII=",
              },
            ],
          }
        : {}),
    };
    const next = { ...input, text: kind === "same" ? "A" : "B", attachments: undefined };
    h.task.sendPrompt.mockRejectedValueOnce(new Error("lost"));
    query.mockRejectedValueOnce(new Error("query lost"));
    let failed = false;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!failed && url.endsWith("/sendmessage")) {
        failed = true;
        throw new Error("notice failed");
      }
      return original(url, init);
    });
    const run = async (
      owner: ReturnType<typeof host>,
      messages: (typeof input)[],
      buf?: string,
    ) => {
      const done = Promise.withResolvers<void>();
      const runtime = createWeixinChannelRuntime({
        ...owner.weixin,
        runBackgroundTasks: true,
        getUpdates: vi
          .fn()
          .mockResolvedValueOnce({ messages, buf })
          .mockImplementation(({ signal }) => {
            done.resolve();
            return new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(new Error("aborted"))),
            );
          }),
        statusSink: {
          ...owner.weixin.statusSink,
          setRuntimeStatus(info) {
            if (info.status === "error") done.resolve();
          },
        },
      });
      try {
        await runtime.refresh();
        await done.promise;
      } finally {
        await runtime.dispose();
      }
    };
    await run(h, [input], kind === "flat" ? undefined : "one");
    expect(failed).toBe(true);
    expect(h.task.sendPrompt).toHaveBeenCalledOnce();
    expect(await h.weixin.readWeixinGetUpdatesBuf(config.id)).toBeUndefined();
    await h.service.disposeAllAndWait();
    const B = host(b);
    await run(B, kind === "insert" ? [next, input] : [input, next], "two");
    expect(B.task.sendPrompt.mock.calls.map(([p]) => p.content)).toEqual([next.text]);
    expect(outgoing().filter((msg) => JSON.stringify(msg).includes("无法确认"))).toHaveLength(1);
    expect(await B.weixin.readWeixinGetUpdatesBuf(config.id)).toBe("two");
    expect((await b.readState()).polling?.[config.id]?.pending).toEqual({});
    const { taskId, traceId } = B.task.sendPrompt.mock.calls[0]![0];
    const emit = (type: string) =>
      B.subscriptions[0]!.listener({
        type,
        taskId,
        traceId,
        inputId: traceId,
        stopReason: "end_turn",
        startedAt: 1,
      } as ZCodeStreamEvent);
    await emit("task_run_started");
    await emit("task_complete");
    await run(B, [input], "three");
    expect(B.task.sendPrompt).toHaveBeenCalledTimes(2);
  },
);

// OW-P111：经过真实序列化，回查时与回查后的切换都必须在接收端派发前截住。
for (const provider of ["telegram", "weixin"] as const) {
  it.each(["other", "during", "after"] as const)(
    provider + " 远端 RPC 同号补交 %s",
    async (kind) => {
      const config = polledBot(provider);
      const identity = (path: string) =>
        buildServerRemoteWorkspaceIdentity({ serverId: "fixture", workspacePath: path });
      const context = {
        ...existing(config),
        hostId: "remote",
        workspaceIdentity: identity(workspacePath),
        ...(provider === "weixin" ? { privateRecipientId: member, weixinActivatedAt: 1 } : {}),
      };
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: { poll: context } });
      const [left, right] = createQueuePair();
      const client = new ChannelClient(left),
        server = new ChannelServer(right, "fixture");
      const taskId = context.activeTaskId!;
      const load = (path: string, id: string) =>
        adapter.onDynamicTaskEvent({
          taskId: id,
          workspacePath: path,
          workspaceIdentity: identity(path),
          deliveryKind: "bot-channel-continuous",
        });
      const send = vi.fn(async ({ envelope }) => decision(envelope.commandId));
      send.mockRejectedValueOnce(new Error("lost"));
      const query = vi.fn(async ({ commands: [key] }) => {
        if (kind !== "after") load("/different", kind === "other" ? "other" : taskId);
        return { results: [{ key, result: "unknown" }] };
      });
      const event = () => ({ dispose() {} });
      const adapter = createZCodeTaskServiceAdapter({
        zcodeAgentService: {
          sendConversationCommandV4: send,
          queryConversationCommandsV4: query,
          disposeAll: vi.fn(),
        },
        taskIndexRepo: { close: vi.fn() },
        taskIndexSyncer: {
          onSessionReadyEvent: event,
          onSessionTerminalEvent: event,
          ensureSessionSubscription: vi.fn(),
          disposeAll: vi.fn(),
        },
      } as never);
      const requests: Parameters<IZCodeTaskService["sendPrompt"]>[0][] = [];
      const remote = {
        sendPrompt: (request: Parameters<IZCodeTaskService["sendPrompt"]>[0]) => {
          requests.push(request);
          if (kind === "after" && requests.length === 2) load("/different", taskId);
          return adapter.sendPrompt(request);
        },
        queryBotInput: adapter.queryBotInput,
        getTaskModelSelection: async () => selection,
        resumeTask: async () => {
          load(workspacePath, taskId);
        },
        getTaskSnapshot: async () => null,
        getTaskConfigOptions: async () => [],
        listDeletedTaskIds: async () => [],
        listTasks: async () => [],
        onDynamicTaskEvent: () => () => ({ dispose() {} }),
      };
      server.registerChannel("task", ProxyChannel.fromService(remote));
      const h = host(
        a,
        undefined,
        undefined,
        ProxyChannel.toService<IZCodeTaskService>(client.getChannel("task")),
      );
      try {
        const result = await polledMessage(h, config, 90);
        expect(result.ok).toBe(true);
        expect(query).toHaveBeenCalledOnce();
        expect(requests).toHaveLength(kind === "during" ? 1 : 2);
        expect(send).toHaveBeenCalledTimes(kind === "other" ? 2 : 1);
        if (requests.length === 2) expect(requests[1]).toEqual(requests[0]);
        for (const [request] of send.mock.calls)
          expect(request).toMatchObject({
            workspacePath,
            workspaceIdentity: context.workspaceIdentity,
            envelope: { sessionId: taskId, commandId: requests[0]!.traceId },
          });
        if (kind === "other") expect(result.replies).toEqual([]);
        else expect(result.replies[0]?.text).toContain("无法确认");
      } finally {
        await h.service.disposeAllAndWait();
        client.dispose();
        server.dispose();
        (adapter as unknown as { disposeAll(): void }).disposeAll();
      }
    },
  );
}

// OW-P110：延迟项目代理转发前的目录读取，分别观察 RPC、任务适配器与 V4 命令。
for (const provider of ["telegram", "weixin"] as const) {
  for (const method of [
    "respondPermission",
    "respondElicitation",
    "sendPrompt",
    "createTask",
  ] as const) {
    const stages = [
      "normal",
      "off",
      "cycle",
      "owner",
      "lateOwner",
      ...(method === "createTask" ? [] : ["lost"]),
      ...(method === "sendPrompt" ? ["retry", "retryCycle"] : []),
    ];
    it.each(stages)(provider + " 项目租约与派发 " + method + " %s", async (stage) => {
      const config = polledBot(provider);
      const workspaceIdentity = buildServerRemoteWorkspaceIdentity({
        serverId: "fixture",
        workspacePath,
      });
      const hostId = remoteHostIdFromWorkspaceIdentity(workspaceIdentity)!;
      const context = { ...existing(config), workspaceIdentity, hostId };
      const taskId = context.activeTaskId!;
      if (method === "createTask")
        Object.assign(context, {
          mode: "draft",
          activeTaskId: null,
          draftOptions: { provider: "glm", modelSelection: selection },
        });
      if (provider === "weixin")
        Object.assign(context, { privateRecipientId: member, weixinActivatedAt: 1 });
      if (method === "respondPermission") context.pendingPermissionOptions = [permission];
      if (method === "respondElicitation")
        context.pendingElicitation = {
          taskId,
          runId: "run",
          requestId: "q",
          actorKey: [
            config.id,
            provider,
            provider === "weixin" ? member : config.providerUserId,
          ].join("::"),
          currentQuestionIndex: 0,
          questions: [
            { question: "如何处理", header: "选择", options: [{ value: "yes", label: "继续" }] },
          ],
          answers: {},
        };
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: { poll: context } });
      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const pause = async () => {
        entered.resolve();
        await release.promise;
      };
      const retry = stage === "retry" || stage === "retryCycle";
      const send = vi.fn(async ({ envelope }) => {
        if (stage === "lost") {
          await pause();
          throw new Error("synthetic lost ack");
        }
        return decision(envelope.commandId);
      });
      if (retry) send.mockRejectedValueOnce(new Error("synthetic lost ack"));
      const query = vi.fn(async ({ commands: [key] }) => ({
        results: [{ key, result: retry ? "unknown" : decision(key.commandId) }],
      }));
      const event = () => ({ dispose() {} });
      const adapter = createZCodeTaskServiceAdapter({
        zcodeAgentService: {
          sendConversationCommandV4: send,
          queryConversationCommandsV4: query,
          disposeAll: vi.fn(),
        },
        taskIndexRepo: { close: vi.fn() },
        taskIndexSyncer: {
          onSessionReadyEvent: event,
          onSessionTerminalEvent: event,
          ensureSessionSubscription: vi.fn(),
          disposeAll: vi.fn(),
        },
      } as never);
      adapter.onDynamicTaskEvent({
        taskId,
        workspacePath,
        workspaceIdentity,
        deliveryKind: "bot-channel-continuous",
      });
      const [left, right] = createQueuePair();
      const client = new ChannelClient(left),
        server = new ChannelServer(right, "fixture");
      const remote = {
        createTask: vi.fn(async (_params: object) => ({ taskId, workspacePath, provider: "glm" })),
        respondPermission: vi.fn(adapter.respondPermission),
        respondElicitation: vi.fn(adapter.respondElicitation),
        sendPrompt: vi.fn(adapter.sendPrompt),
        queryBotInput: adapter.queryBotInput,
        getTaskModelSelection: async () => selection,
        resumeTask: vi.fn(),
        getTaskSnapshot: async () => null,
        getTaskConfigOptions: async () => [],
        listDeletedTaskIds: async () => [],
        listTasks: async () => [],
        onDynamicTaskEvent: () => event,
      };
      server.registerChannel("task", ProxyChannel.fromService(remote));
      const channel = client.getChannel("task");
      const calls = vi.spyOn(channel, "call");
      const dispatches = () => calls.mock.calls.filter(([name]) => name === method).length;
      let checking = false;
      const taskService = new Proxy(ProxyChannel.toService<IZCodeTaskService>(channel), {
        get(target, key, receiver) {
          if (key === method) checking = true;
          return Reflect.get(target, key, receiver);
        },
      });
      const connection = {
        owner: {},
        taskService,
        agentService: { syncAppRuntimePreferences: vi.fn() },
        modelSelectionService: {
          getView: vi.fn().mockResolvedValue({
            preferredSelection: selection,
            effectiveSelection: selection,
            providers: [],
          }),
        },
        bindWorkspace: vi.fn(),
      };
      let online = connection;
      const runtime = createBotProjectRuntime({
        remoteProjectService: {
          readDirectory: async () => {
            if (checking) {
              checking = false;
              if (stage !== "lost" && (!retry || send.mock.calls.length === 1)) await pause();
            }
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
        onConnectionsChanged: () => ({ dispose() {} }),
        readBoundTargets: async () => [],
        readRuntimePreferences: async () => ({ askUserQuestionAutoResolutionEnabled: false }),
        warn: vi.fn(),
      });
      const A = host(a, undefined, undefined, runtime),
        B = host(b);
      const callback = vi.spyOn(
        provider === "telegram" ? A.cursor : A.weixin,
        "processProviderCallback",
      );
      const text =
        method === "respondPermission"
          ? "/permission 1"
          : method === "respondElicitation"
            ? "1"
            : "继续";
      const poll = await pollBatch(A, config, [81], { text, release: release.resolve });
      try {
        await entered.promise;
        const sent = stage === "lost" || retry ? 1 : 0;
        expect(dispatches()).toBe(sent);
        expect(remote[method]).toHaveBeenCalledTimes(sent);
        expect(send).toHaveBeenCalledTimes(sent);
        if (stage === "owner") online = { ...connection, owner: {} };
        else if (stage === "lateOwner") {
          // 租约已通过，切到本机锁内读取时物理连接才换代，仍不能转给旧连接。
          const read = a.readConfig.bind(a);
          vi.spyOn(a, "readConfig").mockImplementationOnce(async () => {
            online = { ...connection, owner: {} };
            return read();
          });
        } else if (stage !== "normal" && stage !== "retry") {
          const off = await B.service.saveBot({
            previous: config,
            bot: { ...config, enabled: false },
          });
          if (stage !== "off")
            await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
        }
        expect(dispatches()).toBe(sent);
        release.resolve();
        const result = await callback.mock.results[0]!.value;
        const count = stage === "retry" ? 2 : stage === "normal" ? 1 : sent;
        expect(dispatches()).toBe(count);
        expect(remote[method]).toHaveBeenCalledTimes(count);
        expect(send).toHaveBeenCalledTimes(count);
        if (count) {
          expect(send.mock.calls[0]![0].envelope.type).toBe(
            method === "sendPrompt" || method === "createTask" ? "sendText" : "resolveInteraction",
          );
          expect(Object.getOwnPropertySymbols(remote[method].mock.calls[0]![0])).toHaveLength(0);
        }
        if (sent && method === "sendPrompt")
          expect(query).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              commands: [
                { sessionId: taskId, commandId: send.mock.calls[0]![0].envelope.commandId },
              ],
            }),
          );
        else expect(query).not.toHaveBeenCalled();
        if (stage === "retry")
          expect(send.mock.calls[1]![0].envelope.commandId).toBe(
            send.mock.calls[0]![0].envelope.commandId,
          );
        await poll.dispose();
        if (stage === "normal") return;
        const interrupted = stage === "off" || stage === "cycle";
        const saved = await b.readState();
        if (interrupted) expect(result.status).toBe(409);
        // 换 owner 或回执丢失不能让重投再答一次，也不能误记为停用拦截。
        else expect(result.ok).toBe(true);
        expect(Object.keys(saved.polling?.poll?.pending ?? {})).toHaveLength(0);
        expect(saved.polling?.poll?.interrupted?.length ?? 0).toBe(interrupted ? 1 : 0);
        if (stage === "off") {
          const off = (await b.readConfig()).bots[0]!;
          await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
        }
        await A.service.disposeAllAndWait();
        const next = host(new BotsRepo(), undefined, undefined, runtime);
        const replay = await polledMessage(next, config, 81, text);
        expect(replay.replies).toHaveLength(interrupted ? 1 : 0);
        if (interrupted) expect(replay.replies[0]?.text).toMatch(/停用.*重新发送/u);
        expect(dispatches()).toBe(count);
        if (interrupted) {
          await polledMessage(next, config, 82, text);
          expect(dispatches()).toBe(1);
          expect(send).toHaveBeenCalledOnce();
        }
        await next.service.disposeAllAndWait();
      } finally {
        await poll.dispose();
        await A.service.disposeAllAndWait();
        client.dispose();
        server.dispose();
        (adapter as unknown as { disposeAll(): void }).disposeAll();
      }
    });
  }
}

// OW-P111：真实 RPC 会移除 Host 内的 Symbol，不能把未收到命令号当作未提交。
for (const provider of ["telegram", "weixin"] as const) {
  it.each(["lost", "denied", "accepted", "text"] as const)(
    provider + " 远端 RPC 回执 %s",
    async (kind) => {
      const config = polledBot(provider);
      const context = {
        ...existing(config),
        hostId: "remote",
        workspaceIdentity: buildServerRemoteWorkspaceIdentity({
          serverId: "fixture",
          workspacePath,
        }),
        ...(provider === "weixin" ? { privateRecipientId: member, weixinActivatedAt: 1 } : {}),
        ...(kind === "text" ? {} : { pendingPermissionOptions: [permission] }),
      };
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: { poll: context } });
      const [left, right] = createQueuePair();
      const client = new ChannelClient(left),
        server = new ChannelServer(right, "fixture");
      const respond = vi.fn(async (_input: object) => true);
      if (kind === "denied")
        respond.mockRejectedValueOnce(
          Object.assign(new Error("denied"), { code: "ZCODE_V4_COMMAND_REJECTED" }),
        );
      if (kind === "lost") respond.mockRejectedValueOnce(new Error("missing reply"));
      const send = vi.fn(async (_input: { traceId: string }) => {
        throw new Error("missing reply");
      });
      const query = vi.fn(async () => "unknown");
      const remote = {
        respondPermission: respond,
        sendPrompt: send,
        queryBotInput: query,
        getTaskModelSelection: async () => selection,
        resumeTask: async () => {},
        getTaskSnapshot: async () => null,
        getTaskConfigOptions: async () => [],
        listDeletedTaskIds: async () => [],
        listTasks: async () => [],
        onDynamicTaskEvent: () => () => ({ dispose() {} }),
      };
      server.registerChannel("task", ProxyChannel.fromService(remote));
      const proxy = ProxyChannel.toService<IZCodeTaskService>(client.getChannel("task"));
      const h = host(a, undefined, undefined, proxy);
      const deliver = () =>
        polledMessage(h, config, 88, kind === "text" ? "remote" : "/permission 1");
      try {
        const first = await deliver();
        expect(first.ok).toBe(kind !== "denied");
        if (kind === "lost" || kind === "text")
          expect(first.replies[0]?.text).toContain("无法确认");
        const handled = async () =>
          Boolean((await a.readState()).bots.poll?.pendingPermissionOptions?.[0]?.handledAt);
        expect(await handled()).toBe(kind === "accepted");
        expect((await deliver()).ok).toBe(true);
        expect(await handled()).toBe(kind === "accepted" || kind === "denied");
        if (kind === "text") {
          expect(send).toHaveBeenCalledOnce();
          expect(query).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              commandId: send.mock.calls[0]![0].traceId,
              workspaceIdentity: context.workspaceIdentity,
            }),
          );
        } else {
          expect(respond).toHaveBeenCalledTimes(kind === "denied" ? 2 : 1);
          expect(Object.getOwnPropertySymbols(respond.mock.calls[0]![0])).toHaveLength(0);
          expect(query).not.toHaveBeenCalled();
        }
        await h.service.disposeAllAndWait();
        const restart = host(b, undefined, undefined, proxy);
        await polledMessage(restart, config, 88, kind === "text" ? "remote" : "/permission 1");
        expect(send).toHaveBeenCalledTimes(kind === "text" ? 1 : 0);
        expect(respond).toHaveBeenCalledTimes(kind === "text" ? 0 : kind === "denied" ? 2 : 1);
        await restart.service.disposeAllAndWait();
      } finally {
        await h.service.disposeAllAndWait();
        client.dispose();
        server.dispose();
      }
    },
  );
}

// OW-P111：真实适配器生成交互命令号，不能用渠道消息号查询或假定可以重发。
for (const provider of ["telegram", "weixin"] as const) {
  it.each(["rejected", "accepted", "unknown", "mismatch", "queryRejected"] as const)(
    provider + " 交互命令 %s 按原命令回查或保留原请求",
    async (kind) => {
      const { h, config, state } = await preparedPoll(provider);
      await a.updateContext(config.id, () => ({
        ...state,
        pendingPermissionOptions: [permission],
      }));
      const target = { taskId: state.activeTaskId!, workspacePath };
      let sent = "";
      const send = vi.fn(async ({ envelope }) => {
        sent = envelope.commandId;
        expect(envelope.type).toBe("resolveInteraction");
        expect(envelope.payload.interactionId).toBe(permission.requestId);
        if (kind === "rejected") return decision(sent, "rejected");
        throw new Error("synthetic lost ack");
      });
      const query = vi.fn(async ({ commands: [key] }) => ({
        results: [
          {
            key,
            result:
              kind === "unknown"
                ? "unknown"
                : decision(
                    kind === "mismatch" ? "another" : sent,
                    kind === "queryRejected" ? "rejected" : "accepted",
                  ),
          },
        ],
      }));
      const event = () => ({ dispose() {} });
      const adapter = createZCodeTaskServiceAdapter({
        zcodeAgentService: {
          sendConversationCommandV4: send,
          queryConversationCommandsV4: query,
          disposeAll: vi.fn(),
        },
        taskIndexRepo: { close: vi.fn() },
        taskIndexSyncer: {
          onSessionReadyEvent: event,
          onSessionTerminalEvent: event,
          ensureSessionSubscription: vi.fn(),
          disposeAll: vi.fn(),
        },
      } as never);
      try {
        adapter.onDynamicTaskEvent({ ...target, deliveryKind: "bot-channel-continuous" });
        Object.assign(h.task, {
          respondPermission: adapter.respondPermission,
          queryBotInput: adapter.queryBotInput,
        });
        const click = () => polledMessage(h, config, 87, "/permission 1");
        const result = await click();
        const option = async () =>
          (await a.readState()).bots[config.id]!.pendingPermissionOptions![0]!;
        expect(sent).toBeTruthy();
        expect(sent).not.toBe("87");
        expect(send).toHaveBeenCalledOnce();
        if (kind === "rejected") expect(query).not.toHaveBeenCalled();
        else
          expect(query).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              commands: [{ sessionId: target.taskId, commandId: sent }],
            }),
          );
        const retryable = kind === "rejected" || kind === "queryRejected";
        expect(result.ok).toBe(!retryable);
        expect(Boolean((await option()).handledAt)).toBe(kind === "accepted");
        if (retryable) {
          send.mockImplementationOnce(async ({ envelope }) => decision(envelope.commandId));
          expect((await click()).ok).toBe(true);
          expect((await option()).handledAt).toBeTruthy();
        } else if (kind !== "accepted") expect(result.replies[0]?.text).toContain("无法确认");
        await click();
        expect(send).toHaveBeenCalledTimes(retryable ? 2 : 1);
        await h.service.disposeAllAndWait();
        const B = host(b);
        await polledMessage(B, config, 87, "/permission 1");
        expect(B.task.respondPermission).not.toHaveBeenCalled();
      } finally {
        (adapter as unknown as { disposeAll(): void }).disposeAll();
      }
    },
  );
}

// OW-P113：只要求运行状态投影当前微信激活，不为设置页创建工作区或返回接收人信息。
it.each([false, true])("微信激活投影覆盖无项目、重启、换号，迁移至项目 %s", async (migrate) => {
  await setupWeixin();
  const A = host(a);
  A.readProjects.mockResolvedValue([]);
  const status = async (h: ReturnType<typeof host>) =>
    (await h.service.getStatus()).botRuntime.find((s) => s.botId === wx.id)!;
  const before = await status(A);
  expect.soft(before).toMatchObject({ weixinActivated: false });
  await receive(A, "activate");
  expect((await a.readState()).polling?.wx?.weixinActivatedAt).toBeTruthy();
  expect(await A.service.getBotStates()).toEqual([]);
  expect((await A.service.getStatus()).contextsCount).toBe(0);
  const activated = await status(A);
  expect.soft(activated).toMatchObject({ weixinActivated: true });
  expect(activated).not.toHaveProperty("privateRecipientId");
  expect(activated).not.toHaveProperty("polling");
  expect(activated).not.toHaveProperty("weixinActivatedAt");
  await A.service.disposeAllAndWait();
  const B = host(b);
  expect.soft(await status(B)).toMatchObject({ weixinActivated: true });
  if (migrate) {
    await receive(B, "follow", "follow");
    expect(B.task.sendPrompt).toHaveBeenCalledOnce();
    expect((await b.readState()).polling?.wx?.weixinActivatedAt).toBeUndefined();
    expect((await B.service.getBotStates())[0]?.weixinActivatedAt).toBeTruthy();
    expect.soft(await status(B)).toMatchObject({ weixinActivated: true });
  }
  await B.service.removeBotSecret(wx.id);
  expect.soft(await status(B)).toMatchObject({ weixinActivated: false });
  const previous = (await b.readConfig()).bots[0]!;
  await B.service.saveBot({
    previous,
    bot: { ...previous, providerUserId: "another" },
    credentialValue: "fixture-next",
  });
  expect.soft(await status(B)).toMatchObject({ weixinActivated: false });
  await receive(B, "new-account", "hello", "new-recipient");
  expect.soft(await status(B)).toMatchObject({ weixinActivated: true });
});
it("微信激活投影兼容只有旧会话的文件，不影响其他渠道", async () => {
  await a.writeConfig({ version: 3, bots: [wx, right] });
  await a.writeState({ version: 3, bots: { wx: { ...existing(wx), weixinActivatedAt: 1 } } });
  const status = await host(a).service.getStatus();
  expect(status.botRuntime.find((s) => s.botId === wx.id)).toMatchObject({ weixinActivated: true });
  expect(status.botRuntime.find((s) => s.botId === right.id)).not.toHaveProperty("weixinActivated");
});

// OW-P115：同一 Host、同一配置和接收人。两条队列各自分配 update_id，消息编号可以相同。
it.each(["help", "notice", "accepted", "binding", "same-token", "same-number-new-host"] as const)(
  "Telegram 队列去重 %s 核对绑定、游标、真实提交与重投",
  async (mode) => {
    const { h, config } =
      mode === "notice"
        ? await interruptBatch("telegram", [31]).then(({ B, config }) => ({ h: B, config }))
        : await preparedPoll("telegram");
    const run = (
      owner: ReturnType<typeof host>,
      ids: number[],
      texts: string[],
      firstUpdate: number,
    ) => runPollBatch(owner, config, ids, { texts, firstUpdate });
    const previousText = mode === "help" || mode === "binding" ? "/help" : "相同的输入";
    const oldId = mode === "binding" ? 30 : 31;
    await run(h, [oldId], [previousText], 31);
    expect(await h.cursor.readTelegramOffset(config.id)).toBe(32);
    if (mode === "notice") expect(writes.at(-1)?.body).toMatch(/停用.*重新发送/u);
    const oldInput = h.task.sendPrompt.mock.calls[0]?.[0];
    expect(Boolean(oldInput)).toBe(
      ["accepted", "same-token", "same-number-new-host"].includes(mode),
    );
    h.task.sendPrompt.mockClear();
    h.task.createTask.mockClear();
    // 沿用设置页先解绑、重置会话，再移除凭据和重新录入的顺序。
    await h.service.saveBot({ previous: config, bot: { ...config, providerUserId: undefined } });
    await h.service.resetBotState(config.id);
    const empty = await h.service.removeBotSecret(config.id);
    const replacement = await h.service.saveBot({
      previous: empty,
      bot: empty,
      credentialValue: mode === "same-token" ? "fixture" : "fixture-next",
    });
    expect(replacement.credentialRef).not.toBe(config.credentialRef);
    expect(await h.cursor.readTelegramOffset(config.id)).toBeUndefined();
    if (mode === "same-number-new-host") await h.service.disposeAllAndWait();
    const owner =
      mode === "same-number-new-host"
        ? host(new BotsRepo(), new Map([[replacement.credentialRef!, "fixture-next"]]))
        : h;
    const grant = await owner.service.createBindCode({
      botId: config.id,
      allowedWorkspaces: ["*"],
    });
    const texts = ["/bind " + grant.code, "相同的输入"];
    writes.length = 0;
    await run(owner, [30, 31], texts, 730);
    expect((await b.readConfig()).bots[0]?.providerUserId).toBe("17");
    expect(await owner.cursor.readTelegramOffset(config.id)).toBe(732);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.body).toContain("绑定成功");
    const count = mode === "same-token" ? 0 : 1;
    expect(owner.task.sendPrompt).toHaveBeenCalledTimes(count);
    expect(owner.task.createTask).toHaveBeenCalledTimes(count);
    const poll = (await b.readState()).polling?.poll;
    expect(poll?.consumed ?? []).toHaveLength(count);
    expect(Object.keys(poll?.pending ?? {})).toHaveLength(0);
    if (oldInput && count) {
      const input = owner.task.sendPrompt.mock.calls[0]![0];
      expect(input.taskId).not.toBe(oldInput.taskId);
      expect(input.traceId).toBe(oldInput.traceId);
    }
    // 同批 /bind 从未绑定切到已绑定，重投原批不能再次消耗绑定码或执行消息。
    await run(owner, [30, 31], texts, 730);
    expect(writes).toHaveLength(1);
    expect(owner.task.sendPrompt).toHaveBeenCalledTimes(count);
    if (count) {
      await owner.service.disposeAllAndWait();
      const restart = host(new BotsRepo(), new Map([[replacement.credentialRef!, "fixture-next"]]));
      await run(restart, [31, 32], ["相同的输入", "下一条"], 731);
      expect(restart.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: "下一条" }),
      );
      expect(await restart.cursor.readTelegramOffset(config.id)).toBe(733);
    }
  },
);

it("Telegram 队列去重在直接回调和重连指令中也区分实际队列", async () => {
  const config = polledBot("telegram");
  await a.writeConfig({ version: 3, bots: [config] });
  await a.writeState({
    version: 3,
    bots: {
      poll: {
        ...existing(config),
        hostId: "remote",
        workspaceIdentity: buildServerRemoteWorkspaceIdentity({
          serverId: "fixture",
          workspacePath,
        }),
      },
    },
  });
  const remote = host(b);
  const h = host(a, new Map(), undefined, remote.task as unknown as IZCodeTaskService);
  const first = await polledMessage(h, config, 31, "/reconnect");
  expect(first.ok).toBe(true);
  expect(first.replies).toHaveLength(1);
  const next = await h.service.saveBot({
    previous: config,
    bot: config,
    credentialValue: "fixture-next",
  });
  const switched = await polledMessage(h, next, 31, "/reconnect");
  expect(switched.ok).toBe(true);
  expect(switched.replies).toHaveLength(1);
  expect(switched.replies[0]?.text).toBe(first.replies[0]?.text);
  await runPollBatch(h, next, [31], { text: "/reconnect", firstUpdate: 731 });
  expect(writes).toHaveLength(2);
  expect(await h.cursor.readTelegramOffset(config.id)).toBe(732);
});

// OW-P109：同一轮询连接完成 /bind 后继续使用原 Telegram 队列，不要求重启或换连接。
it.each([false, true])("Telegram 原连接绑定后连续确认，存在项目 %s", async (available) => {
  const config = { ...polledBot("telegram"), providerUserId: undefined };
  await a.writeConfig({ version: 3, bots: [config] });
  await a.writeState({ version: 3, bots: {} });
  const A = host(a);
  if (!available) A.readProjects.mockResolvedValue([]);
  const grant = await A.service.createBindCode({ botId: config.id, allowedWorkspaces: ["*"] });
  const original = globalThis.fetch;
  const offsets: (number | undefined)[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/getUpdates")) return original(url, init);
    offsets.push(JSON.parse(String(init.body)).offset);
    const binding = offsets.length === 1;
    const id = binding ? 61 : 62;
    if (offsets.length <= 2)
      return Response.json({
        ok: true,
        result: [
          {
            update_id: id,
            message: {
              message_id: id,
              from: { id: 17 },
              chat: { id: 17, type: "private" },
              text: binding ? "/bind " + grant.code : "follow",
            },
          },
        ],
      });
    return new Promise<Response>((_, reject) =>
      init.signal!.addEventListener("abort", () => reject(new Error("stopped"))),
    );
  });
  const runtime = createTelegramChannelRuntime({ ...A.cursor, runBackgroundTasks: true });
  try {
    await runtime.refresh();
    await vi.waitFor(() => expect(offsets).toHaveLength(3));
    expect((await a.readConfig()).bots[0]?.providerUserId).toBe("17");
    expect(offsets).toEqual([undefined, 62, 63]);
    expect(await A.cursor.readTelegramOffset(config.id)).toBe(63);
    expect(A.task.sendPrompt).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(A.task.createTask).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(await host(b).cursor.readTelegramOffset(config.id)).toBe(63);
  } finally {
    await runtime.dispose();
  }
});

// OW-P109：没有会话时也必须确认这次消费，项目恢复不能让旧输入变成新任务。
for (const provider of ["telegram", "weixin"] as const) {
  it.each(["unavailable", "offline", "deleted", "other"] as const)(
    provider + " 授权目录边界 %s",
    async (kind) => {
      const config = polledBot(provider);
      const remote = { hostId: "remote", id: "selected" };
      config.allowedWorkspaces = [
        projectSelectionId(kind === "other" ? { hostId: "local", id: "absent" } : remote),
      ];
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: {} });
      const A = host(a);
      A.readDirectory.mockResolvedValue({
        hosts: [
          {
            id: remote.hostId,
            membershipId: "membership",
            connectionStatus: kind === "offline" ? "offline" : "online",
          },
        ],
        entries: [
          {
            id: "entry",
            hostId: remote.hostId,
            projectId: remote.id,
            roots: [],
            deleted: kind === "deleted",
          },
        ],
      });
      A.readProjects.mockImplementation(async (target) => {
        if (!target?.hostId) return kind === "deleted" ? [] : [A.project];
        if (kind === "deleted") return [];
        throw new Error("remote unavailable");
      });
      const result = await polledMessage(A, config, 91);
      const empty = kind === "deleted" || kind === "other";
      expect(result.ok).toBe(empty);
      expect(result.replies[0]?.text).toContain(empty ? "重新发送" : "暂时无法读取项目");
      expect(A.task.createTask).not.toHaveBeenCalled();
      expect(A.task.sendPrompt).not.toHaveBeenCalled();
      if (!empty) expect((await a.readState()).polling?.[config.id]?.consumed).toBeUndefined();
    },
  );
  it(provider + " 无项目提示被明确拒绝，恢复项目后重投只补一次提示", async () => {
    const config = polledBot(provider);
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a);
    A.readProjects.mockResolvedValue([]);
    const original = globalThis.fetch;
    let attempts = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (/\/sendmessage$/iu.test(url) && ++attempts === 1)
        return provider === "telegram"
          ? Response.json({ ok: false, error_code: 429 }, { status: 429 })
          : Response.json({ ret: -1 });
      return original(url, init);
    });
    await expect(polledMessage(A, config, 92)).rejects.toThrow();
    expect.soft((await a.readState()).polling?.[config.id]?.consumed ?? []).toHaveLength(0);
    await A.service.disposeAllAndWait();
    const B = host(b);
    const resent = await polledMessage(B, config, 92);
    expect(resent.ok).toBe(true);
    expect(resent.replies[0]?.text).toContain("重新发送");
    if (provider === "weixin") expect(resent.replies[0]?.text).toContain("已激活");
    await polledMessage(B, config, 92);
    expect(attempts).toBe(2);
    expect(writes).toHaveLength(1);
    expect(B.task.createTask).not.toHaveBeenCalled();
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
  });
  it(provider + " 无项目时旧账号提示迟到不写入换绑后的游标", async () => {
    const config = polledBot(provider);
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a),
      B = host(b);
    A.readProjects.mockResolvedValue([]);
    const original = globalThis.fetch;
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (/\/sendmessage$/iu.test(url)) {
        entered.resolve();
        await resume.promise;
      }
      return original(url, init);
    });
    const poll = await pollBatch(A, config, [93], { release: resume.resolve });
    try {
      await entered.promise;
      await B.service.removeBotSecret(config.id);
      const previous = (await B.service.getConfig()).bots[0]!;
      await B.service.saveBot({
        previous,
        bot: { ...previous, providerUserId: "other" },
        credentialValue: "fixture-next",
      });
      resume.resolve();
      await poll.waitForSecondRequest();
      expect(poll.requests()).toBeGreaterThan(1);
      expect(
        provider === "telegram"
          ? await B.cursor.readTelegramOffset(config.id)
          : await B.weixin.readWeixinGetUpdatesBuf(config.id),
      ).toBeUndefined();
      expect((await a.readState()).bots[config.id]).toBeUndefined();
    } finally {
      await poll.dispose();
    }
  });
  it(provider + " 无项目时真实轮询完成本条消费并开始下一轮", async () => {
    const config = polledBot(provider);
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a);
    A.readProjects.mockResolvedValue([]);
    const poll = await pollBatch(A, config, [41]);
    try {
      await poll.waitForSecondRequest();
      expect(writes).toHaveLength(1);
      expect(writes[0]?.body).toContain("重新发送");
      expect(A.task.createTask).not.toHaveBeenCalled();
      expect(
        provider === "telegram"
          ? await A.cursor.readTelegramOffset(config.id)
          : await A.weixin.readWeixinGetUpdatesBuf(config.id),
      ).toBe(provider === "telegram" ? 42 : "next");
    } finally {
      await poll.dispose();
    }
    expect(poll.requests()).toBe(2);
  });
  it(provider + " 无项目只提示一次，重启后保留游标并只提交用户重发的新消息", async () => {
    const config = polledBot(provider);
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a);
    A.readProjects.mockResolvedValue([]);
    const result = await polledMessage(A, config, 31, "旧输入");
    expect(result.ok).toBe(true);
    expect(result.replies).toHaveLength(1);
    expect.soft(result.replies[0]?.text).toMatch(/项目.*重新发送/);
    if (provider === "weixin") {
      expect.soft(result.replies[0]?.text).toContain("已激活");
      await A.weixin.writeWeixinGetUpdatesBuf(config.id, "next");
    } else await A.cursor.writeTelegramOffset(config.id, 32);
    expect(A.task.createTask).not.toHaveBeenCalled();
    expect(A.task.sendPrompt).not.toHaveBeenCalled();
    expect((await a.readState()).bots.poll).toBeUndefined();
    expect(JSON.stringify(await a.readState())).not.toMatch(/旧输入|fixture/);
    await A.service.disposeAllAndWait();
    const B = host(b);
    const cursor = () =>
      provider === "telegram"
        ? B.cursor.readTelegramOffset(config.id)
        : B.weixin.readWeixinGetUpdatesBuf(config.id);
    expect.soft(await cursor()).toBe(provider === "telegram" ? 32 : "next");
    expect.soft((await polledMessage(B, config, 31, "旧输入")).replies).toHaveLength(0);
    expect.soft(B.task.createTask).not.toHaveBeenCalled();
    expect.soft(writes).toHaveLength(1);
    await polledMessage(B, config, 32, "用户重发");
    await vi.waitFor(() => expect(B.task.sendPrompt).toHaveBeenCalledOnce());
    expect(B.task.sendPrompt.mock.calls[0]?.[0].content).toBe("用户重发");
    expect(await cursor()).toBe(provider === "telegram" ? 32 : "next");
  });
  it(provider + " 无项目不能由读取失败推断，已有任务仍可续聊", async () => {
    const config = polledBot(provider);
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: {} });
    const A = host(a);
    A.readProjects.mockRejectedValueOnce(new Error("temporary failure"));
    const failed = await polledMessage(A, config, 33);
    expect(failed.ok).toBe(false);
    expect(failed.replies[0]?.text).not.toContain("重新发送");
    expect((await a.readState()).bots.poll).toBeUndefined();
    const context = existing(config);
    if (provider === "weixin")
      Object.assign(context, { privateRecipientId: member, weixinActivatedAt: 1 });
    await a.writeState({ version: 3, bots: { poll: context } });
    A.readProjects.mockResolvedValue([]);
    expect((await polledMessage(A, config, 33)).ok).toBe(true);
    await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
    expect(A.task.sendPrompt.mock.calls[0]?.[0].taskId).toBe(context.activeTaskId);
    expect(A.task.createTask).not.toHaveBeenCalled();
  });
}
it.each([false, true])(
  "微信首次普通入站只激活，重投与重启不误建任务，先有轮询游标 %s",
  async (cursorFirst) => {
    await setupWeixin();
    const credentials = new Map<string, string>();
    const A = host(a, credentials);
    if (cursorFirst) await A.weixin.writeWeixinGetUpdatesBuf(wx.id, "poll-cursor");
    const first = await receive(A, "welcome-id");
    expect.soft(A.task.createTask).not.toHaveBeenCalled();
    expect.soft(A.task.sendPrompt).not.toHaveBeenCalled();
    expect(first.ok).toBe(true);
    expect(first.replies).toHaveLength(1);
    expect(first.replies[0]!.text).toContain("已激活");
    expect(first.replies[0]!.text).toContain("机器人命令");
    expect(outgoing()).toMatchObject([
      { from_user_id: wx.providerUserId, to_user_id: member, context_token: "synthetic-context" },
    ]);
    expect(A.save).toHaveBeenCalledOnce();
    const state = (await a.readState()).bots.wx!;
    expect(state.activeTaskId).toBeNull();
    expect(state.weixinActivatedAt).toBeGreaterThan(0);
    expect(JSON.stringify(state)).not.toMatch(/synthetic-context|welcome-id|你好/);
    if (cursorFirst) expect(state.weixinGetUpdatesBuf).toBe("poll-cursor");
    expect((await receive(A, "welcome-id")).replies).toHaveLength(0);
    await A.service.disposeAllAndWait();
    const restart = host(b, credentials);
    expect((await receive(restart, "welcome-id")).replies).toHaveLength(0);
    expect(restart.task.createTask).not.toHaveBeenCalled();
    expect(outgoing()).toHaveLength(1);
    await receive(restart, "second-id", "你好", member, "new-context");
    await vi.waitFor(() => expect(restart.task.sendPrompt).toHaveBeenCalledOnce());
    expect(restart.task.createTask).toHaveBeenCalledOnce();
    expect(restart.task.sendPrompt.mock.calls[0]![0]).toMatchObject({
      taskId: "fresh",
      content: "你好",
    });
    expect([...credentials.values()]).toEqual(["new-context"]);
    await receive(restart, "second-id", "你好");
    expect(restart.task.sendPrompt).toHaveBeenCalledOnce();
    const again = host(new BotsRepo(), credentials);
    await receive(again, "welcome-id");
    expect(again.task.sendPrompt).not.toHaveBeenCalled();
    expect((await a.readState()).bots.wx?.weixinActivatedAt).toBe(state.weixinActivatedAt);
  },
);
it.each(["/help", "/new", "/status", "/reconnect"])(
  "微信首条命令 %s 按命令处理，下一条直接提交",
  async (command) => {
    await setupWeixin();
    const A = host(a);
    const result = await receive(A, "command", command);
    expect(result.replies).toHaveLength(1);
    expect(result.replies[0]!.text).not.toContain("已激活");
    expect(result.replies[0]!.text).toContain(
      command === "/help" ? "机器人命令" : command === "/reconnect" ? "不需要重连" : "草稿",
    );
    expect(A.task.createTask).not.toHaveBeenCalled();
    await receive(A, "following", "next");
    await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
  },
);
it.each(["task", "draft", "activated", "permission", "question"])(
  "微信保留旧状态 %s，不能把首条业务输入吞作激活",
  async (kind) => {
    const active = kind === "task" || kind === "permission" || kind === "question";
    await setupWeixin({
      ...existing(wx),
      mode: active ? "task" : "draft",
      activeTaskId: active ? "old-wx" : null,
      ...(kind === "draft" ? { draftOptions: { provider: "glm" as const } } : {}),
      ...(kind === "activated" ? { weixinActivatedAt: 42 } : {}),
      ...(kind === "permission" ? { pendingPermissionOptions: [permission] } : {}),
      ...(kind === "question"
        ? {
            pendingElicitation: {
              taskId: "old-wx",
              runId: "run",
              requestId: "q",
              actorKey: "wx::weixin::sender",
              currentQuestionIndex: 0,
              questions: [
                {
                  question: "如何处理",
                  header: "选择",
                  options: [{ value: "yes", label: "继续" }],
                },
              ],
              answers: {},
            },
          }
        : {}),
    });
    const A = host(a);
    if (kind === "question") {
      await receive(A, "not-owner", "继续", "other", "wrong-context");
      expect(A.save).not.toHaveBeenCalled();
      expect(A.task.respondElicitation).not.toHaveBeenCalled();
      expect(A.task.sendPrompt).not.toHaveBeenCalled();
      expect((await b.readState()).bots.wx?.privateRecipientId).toBeUndefined();
    }
    const result = await receive(
      A,
      "old",
      kind === "permission" ? "/permission 1" : kind === "question" ? "/status" : "work",
    );
    expect(result.ok).toBe(true);
    expect(result.replies.every((r) => !r.text.includes("已激活"))).toBe(true);
    if (kind === "question") {
      expect((await a.readState()).bots.wx?.pendingElicitation?.requestId).toBe("q");
      await receive(A, "answer", "继续");
      expect(A.task.respondElicitation).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "old-wx", requestId: "q", action: "accept" }),
      );
      expect((await a.readState()).bots.wx?.pendingElicitation).toBeUndefined();
      expect(A.task.sendPrompt).not.toHaveBeenCalled();
    } else if (kind === "permission") {
      expect(A.task.respondPermission).toHaveBeenCalledOnce();
      expect((await a.readState()).bots.wx?.pendingPermissionOptions?.[0]?.handledAt).toBeTruthy();
    } else {
      await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
      expect(A.task.sendPrompt.mock.calls[0]![0].taskId).toBe(active ? "old-wx" : "fresh");
      if (kind === "activated") expect((await a.readState()).bots.wx?.weixinActivatedAt).toBe(42);
    }
  },
);
it("已绑定的微信接收人不被其他发送者覆盖，重新扫码后按新绑定激活", async () => {
  await setupWeixin();
  const credentials = new Map<string, string>();
  const A = host(a, credentials);
  await receive(A, "first");
  const saved = (await a.readState()).bots.wx!;
  await receive(A, "stray", "你好", "other", "other-context");
  expect((await b.readState()).bots.wx).toEqual(saved);
  expect([...credentials.values()]).toEqual(["synthetic-context"]);
  expect(A.task.sendPrompt).not.toHaveBeenCalled();
  await A.service.saveConfig({
    version: 3,
    bots: [{ ...wx, credentialRef: "ref-rebound", providerUserId: "other-bot" }],
  });
  const cleared = (await b.readState()).bots.wx!;
  expect(cleared.privateRecipientId).toBeUndefined();
  expect(cleared.weixinActivatedAt).toBeUndefined();
  expect(credentials.size).toBe(0);
  const next = await receive(A, "first", "你好", member, "replacement-context");
  expect(next.replies[0]?.text).toContain("已激活");
  expect(outgoing().at(-1)).toMatchObject({
    from_user_id: "other-bot",
    to_user_id: member,
    context_token: "replacement-context",
  });
  expect((await b.readState()).bots.wx?.privateBindingId).not.toBe(saved.privateBindingId);
  expect(A.task.createTask).not.toHaveBeenCalled();
});
it("微信账号、入站机器人和启用状态必须匹配，错误目标不占用激活", async () => {
  await setupWeixin();
  const A = host(a);
  const sender = { ...actor(wx), providerUserId: member, providerContextToken: "fixture-context" };
  await A.service.handleInboundMessage({ botId: "another", actor: sender, text: "hello" });
  await A.inbound({ ...sender, chatType: "group", chatId: "room" }, "hello");
  await a.writeConfig({ version: 3, bots: [{ ...wx, enabled: false }] });
  await A.inbound(sender, "hello");
  expect(A.save).not.toHaveBeenCalled();
  expect((await a.readState()).bots.wx).toBeUndefined();
  expect(A.task.createTask).not.toHaveBeenCalled();
});
it("旧版仅轮询生成的默认草稿没有接收人或绑定，首条消息仍需激活", async () => {
  await setupWeixin({
    botId: wx.id,
    workspacePath,
    hostId: "local",
    mode: "draft",
    activeTaskId: null,
    draftOptions: { provider: "glm", mode: "yolo" },
    weixinGetUpdatesBuf: "cursor",
    updatedAt: 1,
  });
  const A = host(a);
  expect((await receive(A, "first")).replies[0]?.text).toContain("已激活");
  expect(A.task.createTask).not.toHaveBeenCalled();
});
it("保存上下文失败后仍可用原消息激活", async () => {
  await setupWeixin();
  const A = host(a);
  A.save.mockRejectedValueOnce(new Error("fixture storage unavailable"));
  expect((await receive(A, "first")).ok).toBe(false);
  expect((await b.readState()).bots.wx?.weixinActivatedAt).toBeUndefined();
  expect((await receive(A, "first")).replies[0]?.text).toContain("已激活");
  expect(A.task.createTask).not.toHaveBeenCalled();
});
it("没有稳定编号的相同正文不按文本去重", async () => {
  await setupWeixin();
  const A = host(a);
  expect((await receive(A, "")).replies[0]?.text).toContain("已激活");
  await receive(A, "");
  await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
});
it("两窗口交错接收同一条微信激活消息只欢迎一次", async () => {
  await setupWeixin();
  const A = host(a),
    B = host(b);
  await A.weixin.writeWeixinGetUpdatesBuf(wx.id, "poll");
  const results = await Promise.all([receive(A, "first"), receive(B, "first")]);
  expect(results.every((r) => r.ok)).toBe(true);
  expect(outgoing()).toHaveLength(1);
  expect(outgoing()[0].item_list[0].text_item.text).toContain("已激活");
  expect(A.task.createTask).not.toHaveBeenCalled();
  expect(B.task.createTask).not.toHaveBeenCalled();
});

// OW-P093：交互从任务订阅发起，从渠道的另一份会话快照确认。按钮和数字选项都走真实解析入口。
async function interactionFixture(
  provider: "telegram" | "weixin",
  bound: boolean,
  standby?: BotsRepo,
) {
  const telegram = provider === "telegram";
  const config = telegram ? { ...right, providerUserId: "17" } : wx;
  const id = config.id;
  const entry = {
    ...existing(config),
    ...(!bound ? { activeTaskId: null, mode: "draft" as const } : {}),
    ...(!telegram ? { privateRecipientId: member, weixinActivatedAt: 1 } : {}),
  };
  if (!standby) {
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: { [id]: entry } });
  }
  const h = host(standby ?? a);
  // 在不启动联网轮询的核心测试里，复用配置刷新入口提前建立同一任务的订阅。
  if (standby) await h.service.saveConfig(await standby.readConfig());
  let n = standby ? 100 : 0;
  // OW-P093：正常点击回传本次实际发送的按钮，校验选项和任务服务收到的回应，不拼装渠道编码。
  const pressTelegram = async (seq: number) => {
    const { activeTaskId, pendingPermissionOptions } = await state();
    expect(pendingPermissionOptions).toHaveLength(1);
    const option = pendingPermissionOptions![0]!;
    expect(option).toMatchObject({
      optionId: "allow",
      command: "approve",
      response: { decision: "allow" },
    });
    expect(option.handledAt).toBeUndefined();
    const card = notifications().at(-1);
    expect(card.chat_id).toBe(config.providerUserId);
    const keyboard = card.reply_markup.inline_keyboard;
    expect(keyboard).toEqual([
      [{ text: option.label, callback_data: expect.stringMatching(/\S/u) }],
    ]);
    const data = keyboard[0][0].callback_data;
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    const before = h.task.respondPermission.mock.calls.length;
    const result = await h.service.handleProviderCallbackResponse("telegram", {
      botId: id,
      update: {
        update_id: seq,
        callback_query: {
          id: "cb-" + seq,
          from: { id: 17 },
          data,
          message: {
            message_id: writes.length,
            chat: { id: 17, type: "private" },
            text: card.text,
            reply_markup: card.reply_markup,
          },
        },
      },
    });
    expect(h.task.respondPermission.mock.calls.slice(before)).toEqual([
      [
        expect.objectContaining({
          taskId: activeTaskId,
          requestId: option.requestId,
          optionId: option.optionId,
          response: option.response,
        }),
      ],
    ]);
    return result;
  };
  const submit = async (text?: string) => {
    const seq = ++n;
    const chat = { id: 17, type: "private" };
    const message = { message_id: seq, from: { id: 17 }, chat, text };
    const result = telegram
      ? text === undefined
        ? await pressTelegram(seq)
        : await h.service.handleProviderCallbackResponse(provider, {
            botId: id,
            update: { update_id: seq, message },
          })
      : await receive(h, String(seq), text ?? "1");
    expect(result.ok).toBe(true);
  };
  const begin = async (text: string) => {
    const count = h.task.sendPrompt.mock.calls.length;
    await submit(text);
    await vi.waitFor(() => expect(h.task.sendPrompt.mock.calls).toHaveLength(count + 1));
    const { taskId, traceId } = h.task.sendPrompt.mock.calls.at(-1)![0];
    expect(taskId).toBe(bound ? entry.activeTaskId : "fresh");
    expect(h.subscriptions).toHaveLength(1);
    const emit = (event: Record<string, unknown>) =>
      h.subscriptions[0]!.listener({
        taskId,
        traceId,
        inputId: traceId,
        ...event,
      } as ZCodeStreamEvent);
    await emit({ type: "task_run_started", startedAt: 1, inputOrigin: "desktop" });
    return emit;
  };
  const state = async () => (await b.readState()).bots[id]!;
  const ask = (requestId: string) => ({
    type: "permission_request",
    requestId,
    kind: "read",
    description: requestId,
    raw: {},
    options: [
      { optionId: "allow", kind: "allow_once", name: "Allow", response: { decision: "allow" } },
    ],
  });
  const question = (requestId: string) => ({
    type: "elicitation_request",
    requestId,
    message: requestId,
    options: [{ value: "first", label: "First" }],
  });
  const notifications = () =>
    writes
      .filter((w) => w.url.endsWith(telegram ? "/sendMessage" : "/sendmessage"))
      .map((w) => JSON.parse(w.body));
  return { h, id, submit, begin, state, ask, question, notifications };
}
for (const provider of ["telegram", "weixin"] as const) {
  // OW-P093：备用窗口在第一次审批前已经订阅。接管后只刷新本轮起点，不放开后续写回。
  it.each(["先确认", "迟到确认", "其他窗口的新请求"])(
    provider + " 复用旧订阅接管私聊，%s",
    async (order) => {
      const A = await interactionFixture(provider, true);
      const B = await interactionFixture(provider, true, b);
      const subscription = B.h.subscriptions[0]!;
      expect(subscription).toBeDefined();
      const first = await A.begin("first");
      await first(A.ask("p1"));
      const next = async () => {
        const second = await B.begin("second");
        expect(B.h.subscriptions[0]).toBe(subscription);
        if (order === "其他窗口的新请求") {
          await a.updateContext(B.id, (latest) => ({
            ...latest!,
            pendingPermissionOptions: [{ ...permission, requestId: "other" }],
          }));
        }
        const before = B.notifications().length;
        await second(B.ask("p2"));
        expect(B.notifications()).toHaveLength(before + (order === "其他窗口的新请求" ? 0 : 1));
      };
      if (order === "迟到确认")
        A.h.task.respondPermission.mockImplementationOnce(async () => {
          await next();
          return true;
        });
      await A.submit();
      if (order !== "迟到确认") {
        expect((await B.state()).pendingPermissionOptions?.[0]?.handledAt).toBeTruthy();
        await first({ type: "task_complete", stopReason: "end_turn" });
        await A.h.service.disposeAllAndWait();
        await next();
      }
      const pending = (await B.state()).pendingPermissionOptions?.[0];
      expect(pending?.requestId).toBe(order === "其他窗口的新请求" ? "other" : "p2");
      expect(pending?.handledAt).toBeUndefined();
      if (order !== "其他窗口的新请求") {
        await B.submit();
        expect(B.h.task.respondPermission.mock.calls.map(([request]) => request.requestId)).toEqual(
          ["p2"],
        );
        expect((await B.state()).pendingPermissionOptions?.[0]?.handledAt).toBeTruthy();
      }
    },
  );
  for (const bound of [false, true])
    it.each(["同轮", "下一轮", "上次回执前"])(
      provider + (bound ? " 已有任务" : " 新任务") + " %s 再次审批",
      async (order) => {
        const { h, submit, begin, state, ask, notifications } = await interactionFixture(
          provider,
          bound,
        );
        let emit = await begin("first");
        await emit(ask("p1"));
        expect((await state()).pendingPermissionOptions?.[0]?.requestId).toBe("p1");
        let before = notifications().length;
        if (order === "上次回执前")
          h.task.respondPermission.mockImplementationOnce(async () => {
            await emit(ask("p2"));
            return true;
          });
        await submit();
        if (order !== "上次回执前") {
          expect((await state()).pendingPermissionOptions?.[0]?.handledAt).toBeTruthy();
          if (order === "下一轮") {
            await emit({
              type: "permission_response",
              requestId: "p1",
              optionId: "allow",
              response: { decision: "allow" },
            });
            await emit({ type: "task_complete", stopReason: "end_turn" });
            emit = await begin("second");
          }
          before = notifications().length;
          await emit(ask("p2"));
        }
        const option = (await state()).pendingPermissionOptions?.[0];
        expect(option?.requestId).toBe("p2");
        expect(option?.handledAt).toBeUndefined();
        expect(notifications()).toHaveLength(before + 1);
        await submit();
        expect(h.task.respondPermission.mock.calls.map(([input]) => input.requestId)).toEqual([
          "p1",
          "p2",
        ]);
        const count = notifications().length;
        await emit(ask("p2"));
        expect((await state()).pendingPermissionOptions?.[0]?.handledAt).toBeTruthy();
        expect(notifications()).toHaveLength(count);
      },
    );
  it(provider + " 连续问答与审批分开更新，旧问答回执不能清掉新问题", async () => {
    const { h, submit, begin, state, ask, question } = await interactionFixture(provider, true);
    const emit = await begin("start");
    await emit(question("q1"));
    await emit(ask("p1"));
    await submit();
    expect((await state()).pendingElicitation?.requestId).toBe("q1");
    await submit("First");
    expect((await state()).pendingElicitation).toBeUndefined();
    await emit(question("q2"));
    await emit({ type: "elicitation_response", requestId: "q1", action: "accept" });
    await emit(ask("p2"));
    expect((await state()).pendingElicitation?.requestId).toBe("q2");
    expect((await state()).pendingPermissionOptions?.[0]?.requestId).toBe("p2");
    await submit();
    await submit("First");
    expect(h.task.respondElicitation.mock.calls.map(([input]) => input.requestId)).toEqual([
      "q1",
      "q2",
    ]);
    expect(h.task.respondPermission.mock.calls.map(([input]) => input.requestId)).toEqual([
      "p1",
      "p2",
    ]);
  });
  it.each(["task", "binding", "recovery"])(
    provider + " 切换 %s 后原订阅不得写入后续审批",
    async (kind) => {
      const { submit, begin, state, ask, id, notifications } = await interactionFixture(
        provider,
        true,
      );
      const emit = await begin("start");
      await emit(ask("p1"));
      await submit();
      const old = await state();
      if (kind === "recovery") {
        await writeFile(join(getAppConfigDir(), BOTS_STATE_FILE), "{");
        await b.recoverStorage(await b.getStorageIssues());
      }
      await b.updateContext(id, () => ({
        ...old,
        ...(kind === "binding"
          ? { privateBindingId: "other" }
          : kind === "task"
            ? { activeTaskId: "new" }
            : {}),
      }));
      const before = notifications().length;
      await emit(ask("p2"));
      expect((await state()).pendingPermissionOptions).toEqual(old.pendingPermissionOptions);
      expect(notifications()).toHaveLength(before);
    },
  );
}

// OW-P107：窗口 A 的旧订阅在窗口 B 切换开关后仍留在内存。手动驱动任务事件，
// 固定在第一次恢复检查之前返回正文或审批，同时保留已退出订阅的回调。
for (const provider of ["telegram", "weixin", "feishu", "lark"] as const) {
  it.each(["正文", "审批"])(
    provider + " 跨窗口重新启用后立即回传首轮%s，不复用旧绑定",
    async (first) => {
      const config = bot("resume", provider);
      if (provider === "feishu" || provider === "lark") config.feishuAppId = "cli_0123456789abcdef";
      const sender = actor(config);
      const state = existing(config);
      if (provider === "weixin") {
        sender.providerUserId = member;
        sender.providerContextToken = "fixture-context";
        state.privateRecipientId = member;
        state.weixinActivatedAt = 1;
      }
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: { resume: state } });
      const A = host(a);
      const B = host(b);
      await A.service.saveConfig(await a.readConfig());
      const old = A.subscriptions[0]!;
      expect(old.taskId).toBe(state.activeTaskId);
      for (const enabled of [false, true]) {
        const previous = (await B.service.getConfig()).bots[0]!;
        await B.service.saveBot({ previous, bot: { ...previous, enabled } });
      }
      const current = async () => (await a.readState()).bots.resume!;
      expect((await current()).privateBindingId).not.toBe(state.privateBindingId);
      const requests = () =>
        writes.filter(({ url }) => /\/(sendMessage|sendmessage)$|\/im\/v1\/messages\?/u.test(url));
      const begin = async (n: number) => {
        await A.inbound({ ...sender, providerMessageId: "in-" + n }, "input-" + n);
        await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledTimes(n));
        const { taskId, traceId, content } = A.task.sendPrompt.mock.calls[n - 1]![0];
        expect([taskId, content]).toEqual([state.activeTaskId, "input-" + n]);
        const emit = (s: typeof old, event: Record<string, unknown>) =>
          s.listener({ taskId, traceId, inputId: traceId, ...event } as ZCodeStreamEvent);
        const start = { type: "task_run_started", startedAt: n, inputOrigin: "desktop" };
        const ask = (requestId: string) => ({
          type: "permission_request",
          requestId,
          kind: "read",
          description: requestId,
          raw: {},
          options: [
            {
              optionId: "allow",
              kind: "allow_once",
              name: "Allow",
              response: { decision: "allow" },
            },
          ],
        });
        const live = A.subscriptions.at(-1)!;
        const before = writes.length;
        await emit(old, start);
        await emit(old, { type: "agent_message_chunk", content: "obsolete" });
        await emit(old, ask("obsolete"));
        await emit(old, { type: "task_complete", stopReason: "end_turn" });
        expect(writes).toHaveLength(before);
        expect((await current()).pendingPermissionOptions).toBeUndefined();
        await emit(live, start);
        if (first === "审批") {
          await emit(live, ask("current"));
          expect((await current()).pendingPermissionOptions?.[0]?.requestId).toBe("current");
        } else {
          const text = "response-" + n;
          await emit(live, { type: "agent_message_chunk", content: text });
          await emit(live, { type: "task_complete", stopReason: "end_turn" });
          expect(writes.slice(before).some((w) => w.body.includes(text))).toBe(true);
        }
        expect(requests()).toHaveLength(n);
        expect(A.subscriptions).toHaveLength(2);
        expect(A.task.createTask).not.toHaveBeenCalled();
        expect(B.task.sendPrompt).not.toHaveBeenCalled();
        return live;
      };
      const active = await begin(1);
      if (first === "正文") {
        expect(await begin(2)).toBe(active);
        // 再经保存入口执行一次同代恢复检查，确认未把本轮订阅重复注册。
        await A.service.saveConfig(await a.readConfig());
        expect(await begin(3)).toBe(active);
      }
    },
  );
}

async function emitPrivateAnswer(
  subscription: ReturnType<typeof host>["subscriptions"][number],
  traceId: string,
  content: string,
) {
  for (const event of [
    { type: "task_run_started", startedAt: 1, inputOrigin: "desktop" },
    { type: "agent_message_chunk", content },
    { type: "task_complete", stopReason: "end_turn" },
  ]) {
    await subscription.listener({
      taskId: subscription.taskId,
      traceId,
      inputId: traceId,
      ...event,
    } as ZCodeStreamEvent);
  }
}

it("跨窗口重新启用并换绑后，只把新回复交给新接收人", async () => {
  const A = host(a);
  const B = host(b);
  const config = { version: 3 as const, bots: [right] };
  await A.service.saveConfig(config);
  const old = A.subscriptions[0]!;
  await B.service.saveConfig({ ...config, bots: [{ ...right, enabled: false }] });
  const next = { ...right, providerUserId: "replacement" };
  await B.service.saveConfig({ ...config, bots: [next] });
  await A.inbound(actor(right), "no longer authorized");
  expect(A.task.sendPrompt).not.toHaveBeenCalled();
  await A.inbound(actor(next), "new recipient");
  await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
  const { taskId, traceId } = A.task.sendPrompt.mock.calls[0]![0];
  expect(taskId).toBe(old.taskId);
  const start = writes.length;
  await emitPrivateAnswer(old, traceId, "old response");
  await emitPrivateAnswer(A.subscriptions.at(-1)!, traceId, "new response");
  const sent = writes.slice(start).filter((w) => w.url.endsWith("/sendMessage"));
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]!.body)).toMatchObject({
    chat_id: next.providerUserId,
    text: "new response",
  });
});

it("跨窗口重新启用后恢复旧任务期间换绑，旧输入不能借用新接收人的订阅", async () => {
  const A = host(a);
  const B = host(b);
  const config = { version: 3 as const, bots: [right] };
  await A.service.saveConfig(config);
  await B.service.saveConfig({ ...config, bots: [{ ...right, enabled: false }] });
  await B.service.saveConfig(config);
  A.task.resumeTask.mockImplementationOnce(async () => {
    await B.service.saveConfig({ ...config, bots: [{ ...right, providerUserId: "replacement" }] });
  });
  await A.inbound(actor(right), "previous user input");
  expect(A.task.resumeTask).toHaveBeenCalledOnce();
  const input = A.task.sendPrompt.mock.calls[0]?.[0];
  // 只核对旧回调的接收范围，不改变准备期间切换绑定时的输入接收约定。
  expect(A.subscriptions.length).toBeGreaterThan(0);
  for (const subscription of A.subscriptions) {
    await emitPrivateAnswer(subscription, input?.traceId ?? "old", "previous response");
  }
  expect(writes.some((w) => w.body.includes("previous response"))).toBe(false);
});

// OW-P110：观察实际派发与通知顺序，覆盖通知触发停用和提交前停用两种不同边界。
for (const provider of ["feishu", "lark", "telegram", "weixin"] as const) {
  for (const first of [false, true]) {
    it.each(["none", "early", "at-prompt", "before"] as const)(
      provider + " 跨窗发送通知 first=" + first + " %s",
      async (phase) => {
        const config = bot("sample", provider);
        if (provider === "feishu" || provider === "lark") config.feishuAppId = "cli_fixture";
        const state = existing(config);
        if (first)
          Object.assign(state, {
            mode: "draft",
            activeTaskId: null,
            draftOptions: { provider: "glm" },
          });
        if (provider === "weixin")
          Object.assign(state, { privateRecipientId: config.providerUserId, weixinActivatedAt: 1 });
        await a.writeConfig({ version: 3, bots: [config] });
        await a.writeState({ version: 3, bots: { sample: state } });
        const events: string[] = [];
        const delivered: BroadcastMessage[] = [];
        const B = host(b);
        let stopping: Promise<void> | undefined;
        const stop = async () => {
          await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
          events.push("disabled");
        };
        const opening = first ? "created" : "resumed";
        const A = host(a, new Map(), async (message) => {
          const { event } = message.payload as BotTaskBroadcastPayload;
          if (typeof event !== "string") return;
          delivered.push(message);
          events.push(event);
          if (
            (phase === "early" && event === opening) ||
            (phase === "at-prompt" && event === "prompt_sent")
          )
            await (stopping ??= stop());
        });
        const mutate = a.withBotMutation.bind(a);
        if (phase === "before")
          vi.spyOn(a, "withBotMutation").mockImplementation(async (id, operation) => {
            if (A.subscriptions.length && !stopping) await (stopping = stop());
            return mutate(id, operation);
          });
        A.task.sendPrompt.mockImplementationOnce(async () => {
          events.push("dispatch");
        });
        const submit = (text: string) =>
          A.inbound({ ...actor(config), providerMessageId: text }, text);
        await submit("first-input");
        await stopping;
        const sends = A.task.sendPrompt.mock.calls.length;
        expect((await b.readConfig()).bots[0]?.enabled).toBe(phase === "none");
        expect(A.task.stopGeneration).not.toHaveBeenCalled();
        expect(A.task.deleteTask).not.toHaveBeenCalled();
        expect(B.task.stopGeneration).not.toHaveBeenCalled();
        const taskId = first ? "fresh" : state.activeTaskId;
        expect((await b.readState()).bots.sample?.activeTaskId).toBe(taskId);
        if (phase === "before") {
          expect(sends).toBe(0);
          expect(events).toEqual(first ? ["disabled", "updated"] : ["disabled"]);
          if (first) {
            expect(delivered[0]?.payload).toMatchObject({ task: { taskId, workspacePath } });
            expect(delivered[0]?.payload).not.toHaveProperty("prompt");
            expect(JSON.stringify(delivered[0])).not.toContain("first-input");
          }
          const current = (await b.readConfig()).bots[0]!;
          await B.service.saveBot({ previous: current, bot: { ...current, enabled: true } });
          await submit("following");
          expect(A.task.sendPrompt).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ taskId, content: "following" }),
          );
          expect(A.task.createTask).toHaveBeenCalledTimes(first ? 1 : 0);
        } else {
          expect(sends).toBe(1);
          expect(events).toEqual([
            "dispatch",
            opening,
            "prompt_sent",
            ...(phase === "none" ? [] : ["disabled"]),
          ]);
          expect(delivered[1]?.payload).toMatchObject({
            taskId,
            prompt: { content: "first-input" },
          });
        }
      },
    );
  }
}

// OW-P110：停用时仍在等模型的输入没有交给工作台。新授权只接收后续输入。
for (const provider of ["feishu", "lark", "telegram", "weixin"] as const) {
  it.each(["disabled", "reenabled", "unchanged"] as const)(
    provider + " 等模型期间的接收授权 %s",
    async (change) => {
      const config = bot("waiting", provider);
      if (provider === "feishu" || provider === "lark") config.feishuAppId = "cli_fixture";
      const draft: BotContextState = {
        ...existing(config),
        activeTaskId: null,
        mode: "draft",
        draftOptions: { provider: "glm" },
        ...(provider === "weixin"
          ? { privateRecipientId: config.providerUserId, weixinActivatedAt: 1 }
          : {}),
      };
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({ version: 3, bots: { waiting: draft } });
      const A = host(a),
        B = host(b);
      const set = (enabled: boolean) =>
        B.service.saveConfig({ version: 3, bots: [{ ...config, enabled }] });
      const entered = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      A.getView.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return { preferredSelection: selection, effectiveSelection: selection, providers: [] };
      });
      const submit = (id: string) => A.inbound({ ...actor(config), providerMessageId: id }, id);
      const pending = submit("waiting");
      await entered.promise;
      if (change !== "unchanged") await set(false);
      if (change === "reenabled") await set(true);
      resume.resolve();
      await pending;
      if (change !== "unchanged") {
        expect(A.task.createTask).not.toHaveBeenCalled();
        expect(A.task.sendPrompt).not.toHaveBeenCalled();
        if (change === "disabled") await set(true);
        await submit("new-input");
      }
      await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
      expect(A.task.sendPrompt.mock.calls[0]![0].content).toBe(
        change === "unchanged" ? "waiting" : "new-input",
      );
    },
  );
  it(provider + " 已接收等回执时停用，任务继续且不重复调用", async () => {
    const config = bot("accepted", provider);
    const state = existing(config);
    if (provider === "weixin")
      Object.assign(state, { privateRecipientId: config.providerUserId, weixinActivatedAt: 1 });
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: { accepted: state } });
    const A = host(a),
      B = host(b);
    const admitted = Promise.withResolvers<void>(),
      ack = Promise.withResolvers<void>();
    A.task.sendPrompt.mockImplementationOnce(async () => {
      admitted.resolve();
      await ack.promise;
    });
    const result = A.inbound(actor(config), "已接收");
    await admitted.promise;
    try {
      await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
      expect((await a.readConfig()).bots[0]?.enabled).toBe(false);
    } finally {
      ack.resolve();
    }
    await result;
    expect(A.task.sendPrompt).toHaveBeenCalledOnce();
    expect(A.task.stopGeneration).not.toHaveBeenCalled();
    expect(B.task.stopGeneration).not.toHaveBeenCalled();
    expect(A.task.deleteTask).not.toHaveBeenCalled();
    expect((await a.readState()).bots.accepted?.activeTaskId).toBe(state.activeTaskId);
  });
  it(provider + " 恢复旧任务期间停用再启用，不提交旧输入", async () => {
    const config = bot("resuming", provider);
    const state = existing(config);
    if (provider === "weixin")
      Object.assign(state, { privateRecipientId: config.providerUserId, weixinActivatedAt: 1 });
    await a.writeConfig({ version: 3, bots: [config] });
    await a.writeState({ version: 3, bots: { resuming: state } });
    const A = host(a),
      B = host(b);
    A.task.resumeTask.mockImplementationOnce(async () => {
      await B.service.saveConfig({ version: 3, bots: [{ ...config, enabled: false }] });
      await B.service.saveConfig({ version: 3, bots: [config] });
    });
    await A.inbound(actor(config), "旧输入");
    expect(A.task.sendPrompt).not.toHaveBeenCalled();
    await A.inbound(actor(config), "新输入");
    await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledOnce());
    expect(A.task.sendPrompt.mock.calls[0]![0].content).toBe("新输入");
    expect(A.task.deleteTask).not.toHaveBeenCalled();
  });
}

// OW-P108：用同一份配置触发与周期检查相同的订阅恢复，精确控制恢复和旧操作返回的顺序。
async function privateResumeRace(
  provider: "telegram" | "weixin" | "feishu" | "lark",
  change: "short" | "long" | "replace" | "unbind",
) {
  const config = bot("race", provider);
  const state = existing(config);
  const original = actor(config);
  if (provider === "feishu" || provider === "lark") config.feishuAppId = "cli_0123456789abcdef";
  if (provider === "weixin") {
    original.providerUserId = member;
    original.providerContextToken = "fixture-context";
    state.privateRecipientId = member;
    state.weixinActivatedAt = 1;
  }
  await a.writeConfig({ version: 3, bots: [config] });
  await a.writeState({ version: 3, bots: { race: state } });
  const A = host(a);
  const B = host(b);
  const refresh = async () => A.service.saveConfig(await a.readConfig());
  const set = async (patch: Partial<BotConfig>) => {
    const previous = (await B.service.getConfig()).bots[0]!;
    return B.service.saveBot({ previous, bot: { ...previous, ...patch } });
  };
  await refresh();
  const old = A.subscriptions[0]!;
  const current = () => A.subscriptions.at(-1)!;
  const taskId = state.activeTaskId!;
  // 合成运行时收到终态后返回已完成的快照，模拟未订阅期间任务仍然可以结束。
  let completed = false;
  Object.assign(A.task, {
    getTaskSnapshot: async () => ({ meta: { status: completed ? "completed" : "running" } }),
    listTasks: async () => [{ taskId, status: completed ? "completed" : "running" }],
  });
  // OW-P110：这组迟到回传的前提是输入已经交给工作台；在发起提交后再停用或换人。
  const changed = Promise.withResolvers<void>();
  A.task.sendPrompt.mockImplementationOnce(async () => {
    if (change === "replace") await set({ providerUserId: "replacement" });
    else if (change === "unbind") {
      await set({ providerUserId: undefined, displayName: undefined });
      await B.service.resetBotState(config.id);
    } else await set({ enabled: false });
    if (change !== "short") await refresh();
    changed.resolve();
  });
  const submit = async (sender: BotActor, content: string) => {
    const count = A.task.sendPrompt.mock.calls.length;
    await A.inbound({ ...sender, providerMessageId: "message-" + content }, content);
    await vi.waitFor(() => expect(A.task.sendPrompt).toHaveBeenCalledTimes(count + 1));
    const prompt = A.task.sendPrompt.mock.calls[count]![0];
    expect([prompt.taskId, prompt.content]).toEqual([taskId, content]);
    expect(A.task.createTask).not.toHaveBeenCalled();
    expect(B.task.sendPrompt).not.toHaveBeenCalled();
    return prompt.traceId;
  };
  const oldId = await submit(original, "previous");
  await changed.promise;
  const emit = (traceId: string, event: Record<string, unknown>) =>
    current().listener({ taskId, traceId, inputId: traceId, ...event } as ZCodeStreamEvent);
  const start = (traceId: string) =>
    emit(traceId, { type: "task_run_started", startedAt: 1, inputOrigin: "desktop" });
  const ask = (traceId: string, direct = false) =>
    emit(traceId, {
      type: "permission_request",
      requestId: "ask-" + traceId,
      kind: "read",
      description: "check",
      // 直接 permission.request 由任务适配器单独生成 traceId，没有 inputId。
      ...(direct ? { traceId: "request-" + traceId, inputId: undefined } : {}),
      raw: {},
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow", response: { decision: "allow" } },
      ],
    });
  const finish = async (traceId: string) => {
    completed = true;
    await emit(traceId, { type: "task_complete", stopReason: "end_turn" });
  };
  const requests = () =>
    writes.filter(({ url }) => /\/(sendMessage|sendmessage)$|\/im\/v1\/messages\?/u.test(url));
  const saved = async () => (await a.readState()).bots.race;
  return {
    A,
    original,
    old,
    oldId,
    current,
    emit,
    start,
    ask,
    finish,
    submit,
    requests,
    saved,
    refresh,
    set,
  };
}

for (const provider of ["telegram", "weixin", "feishu", "lark"] as const) {
  it.each(["long", "short"] as const)(
    provider + " 旧操作跨过停用检查 %s，重新启用后新轮正常回传",
    async (change) => {
      const h = await privateResumeRace(provider, change);
      await h.start(h.oldId);
      await h.emit(h.oldId, { type: "agent_message_chunk", content: "disabled output" });
      await h.finish(h.oldId);
      expect(h.requests()).toHaveLength(0);
      await h.set({ enabled: true });
      const first = await h.submit(h.original, "first");
      await emitPrivateAnswer(h.current(), first, "fresh response");
      expect(h.requests()).toHaveLength(1);
      expect(writes.some((w) => w.body.includes("fresh response"))).toBe(true);
      const live = h.current();
      await h.refresh();
      const next = await h.submit(h.original, "next");
      await h.start(next);
      await h.ask(next);
      expect((await h.saved())?.pendingPermissionOptions?.[0]?.requestId).toBe("ask-" + next);
      expect(h.requests()).toHaveLength(2);
      expect(h.current()).toBe(live);
      expect(h.A.task.sendPrompt).toHaveBeenCalledTimes(3);
    },
  );
}

for (const provider of ["telegram", "feishu", "lark"] as const) {
  it.each(["text", "permission", "direct"])(
    provider + " 同任务换人已恢复，旧轮 %s 不得借用新订阅",
    async (kind) => {
      const h = await privateResumeRace(provider, "replace");
      expect(h.current()).not.toBe(h.old);
      expect((await h.saved())?.activeTaskId).toBe(h.old.taskId);
      const before = writes.length;
      await h.start(h.oldId);
      if (kind === "text")
        await h.emit(h.oldId, { type: "agent_message_chunk", content: "previous output" });
      else await h.ask(h.oldId, kind === "direct");
      await h.finish(h.oldId);
      expect(writes).toHaveLength(before);
      expect((await h.saved())?.pendingPermissionOptions).toBeUndefined();
      const sender = { ...h.original, providerUserId: "replacement" };
      const first = await h.submit(sender, "current text");
      await emitPrivateAnswer(h.current(), first, "current answer");
      expect(h.requests()).toHaveLength(1);
      expect(h.requests()[0]!.body).toContain("replacement");
      expect(writes.some((w) => w.body.includes("current answer"))).toBe(true);
      const next = await h.submit(sender, "current");
      await h.start(next);
      await h.ask(next, kind === "direct");
      await h.ask(h.oldId);
      await h.emit(h.oldId, { type: "agent_message_chunk", content: "late output" });
      await h.finish(h.oldId);
      expect((await h.saved())?.pendingPermissionOptions?.[0]?.requestId).toBe("ask-" + next);
      expect(h.requests()).toHaveLength(2);
      expect(h.requests()[1]!.body).toContain("replacement");
      expect(writes.some((w) => w.body.includes("late output"))).toBe(false);
      expect(h.A.task.sendPrompt).toHaveBeenCalledTimes(3);
    },
  );
}

it("同任务换人对照：设置页解绑重置任务后，旧订阅不能恢复原任务或发出消息", async () => {
  const h = await privateResumeRace("telegram", "unbind");
  await h.start(h.oldId);
  await h.ask(h.oldId);
  await h.finish(h.oldId);
  expect((await h.saved())?.activeTaskId ?? null).toBeNull();
  expect(h.requests()).toHaveLength(0);
});

// OW-P093：两个 Host 各自持有同一群的草稿，任务创建返回前另一窗口可完成 /new。
async function groupDraftFixture(provider: "feishu" | "lark") {
  const config = bot("team", provider);
  const chatId = "oc_team";
  const who: BotActor = { ...actor(config), chatId, chatType: "group" };
  const key = getBotConversationKey(who);
  const topic = getBotConversationKey({ ...who, threadId: "thread" });
  const another = getBotConversationKey({ ...who, chatId: "oc_other" });
  await a.writeConfig({ version: 3, bots: [config] });
  const draft: BotContextState = {
    botId: config.id,
    workspacePath,
    hostId: "local",
    mode: "draft",
    activeTaskId: null,
    updatedAt: 1,
    draftOptions: { provider: "glm", mode: "default" },
    group: {
      chatId,
      enabled: true,
      name: "test",
      ownerId: who.providerUserId,
      authorizationId: "auth",
      taskIds: ["history"],
      currentOptions: {},
    },
  };
  const sibling = {
    ...draft,
    mode: "task" as const,
    activeTaskId: "topic-task",
    group: { ...draft.group!, threadId: "thread", taskIds: ["topic-task"] },
  };
  await a.writeState({
    version: 3,
    bots: {
      [key]: draft,
      [topic]: sibling,
      [another]: { ...draft, group: { ...draft.group!, chatId: "oc_other" } },
    },
  });
  let seq = 0;
  const send = (h: ReturnType<typeof host>, text: string, actor = who) =>
    h.service.handleInboundMessage({
      botId: config.id,
      actor: { ...actor, providerMessageId: "om_" + ++seq },
      text,
      mentionedBot: true,
    });
  const state = async () => (await b.readState()).bots[key]!;
  const A = host(a),
    B = host(b);
  return { A, B, send, state, who, topic };
}
for (const provider of ["feishu", "lark"] as const) {
  it.each(["旧草稿", "已经新建过"])(
    provider + " %s 创建时 /new 使原准备失效，下一条由新草稿接收",
    async (kind) => {
      const { A, B, send, state, topic } = await groupDraftFixture(provider);
      if (kind === "已经新建过") await send(B, "/new");
      const previousTopic = (await a.readState()).bots[topic];
      A.task.createTask.mockImplementationOnce(async () => {
        expect((await send(B, "/new"))[0]?.text).toContain("草稿");
        expect((await state()).activeTaskId).toBeNull();
        return { taskId: "stale", workspacePath, provider: "glm" };
      });
      const result = await send(A, "old input").then(
        () => "accepted",
        (e) => String(e),
      );
      expect.soft(result).toMatch(/conversation changed/i);
      expect.soft((await state()).activeTaskId).toBeNull();
      expect.soft(A.task.submitBotGroupInput).not.toHaveBeenCalled();
      expect
        .soft(A.task.deleteTask)
        .toHaveBeenCalledWith(expect.objectContaining({ taskId: "stale" }));
      expect.soft(A.subscriptions).toHaveLength(0);
      await Promise.all([A.service.disposeAllAndWait(), B.service.disposeAllAndWait()]);
      const restart = host(new BotsRepo());
      await send(restart, "next input");
      expect(restart.task.submitBotGroupInput.mock.calls.map(([v]) => v.taskId)).toEqual(["fresh"]);
      expect(restart.subscriptions.map((s) => s.taskId)).toEqual(["fresh"]);
      expect((await state()).group).toMatchObject({
        authorizationId: "auth",
        taskIds: ["history", "fresh"],
      });
      expect((await b.readState()).bots[topic]).toEqual(previousTopic);
    },
  );
  it.each(["查看状态", "另一群", "非群主"])(
    provider + " 首发时 %s 不使本群草稿失效",
    async (kind) => {
      const { A, B, send, who, state } = await groupDraftFixture(provider);
      A.task.createTask.mockImplementationOnce(async () => {
        if (kind === "查看状态") await send(B, "/status");
        else
          await send(
            B,
            "/new",
            kind === "另一群"
              ? { ...who, chatId: "oc_other" }
              : { ...who, providerUserId: "other" },
          );
        return { taskId: "authorized", workspacePath, provider: "glm" };
      });
      await send(A, "ordinary");
      expect(A.task.submitBotGroupInput.mock.calls.map(([v]) => v.taskId)).toEqual(["authorized"]);
      expect(A.task.deleteTask).not.toHaveBeenCalled();
      expect((await state()).activeTaskId).toBe("authorized");
    },
  );
  // OW-P093：记录 pending 和发起任务调用之间可能发生连接交接。切入新草稿后，不能再发出旧输入。
  it.each(["持久化后", "订阅准备中"])(
    provider + " %s 切换草稿，只拒绝未提交的旧消息",
    async (stage) => {
      const { A, B, send, state, who } = await groupDraftFixture(provider);
      A.task.createTask.mockResolvedValueOnce({ taskId: "old", workspacePath, provider: "glm" });
      const inputs = async () => Object.values((await state()).group!.inputs ?? {});
      let switched = false;
      const switchDraft = async () => {
        expect(await inputs()).toMatchObject([{ taskId: "old", admission: "pending" }]);
        expect(A.task.submitBotGroupInput).not.toHaveBeenCalled();
        switched = true;
        expect((await send(B, "/new"))[0]?.text).toContain("草稿");
        expect((await state()).activeTaskId).toBeNull();
      };
      if (stage === "持久化后") {
        const update = a.updateState.bind(a);
        vi.spyOn(a, "updateState").mockImplementation(async (...args) => {
          const saved = await update(...args);
          if (!switched && saved && (await inputs()).some((i) => i.admission === "pending"))
            await switchDraft();
          return saved;
        });
      } else {
        vi.spyOn(A.task, "getBotGroupTaskBlockReason").mockImplementationOnce(async () => {
          await switchDraft();
          return null;
        });
      }
      await send(A, "prior");
      expect(switched).toBe(true);
      expect.soft(A.task.submitBotGroupInput).not.toHaveBeenCalled();
      expect.soft(await inputs()).toMatchObject([{ taskId: "old", admission: "rejected" }]);
      expect(A.task.deleteTask).not.toHaveBeenCalled();
      await send(B, "next");
      const replay = host(new BotsRepo());
      await replay.inbound({ ...who, providerMessageId: "om_1" }, "prior");
      expect(replay.task.submitBotGroupInput).not.toHaveBeenCalled();
      expect(B.task.submitBotGroupInput.mock.calls.map(([v]) => v.taskId)).toEqual(["fresh"]);
      expect(await inputs()).toMatchObject([
        { taskId: "old", admission: "rejected" },
        { taskId: "fresh", admission: "accepted" },
      ]);
    },
  );
  it(provider + " 任务服务调用结果未知时原记录仍待核对", async () => {
    const { A, send, state } = await groupDraftFixture(provider);
    A.task.submitBotGroupInput.mockRejectedValueOnce(new Error("fixture lost acknowledgement"));
    await expect(send(A, "submitted")).rejects.toThrow("fixture lost acknowledgement");
    expect(A.task.submitBotGroupInput).toHaveBeenCalledOnce();
    expect(Object.values((await state()).group!.inputs!)).toMatchObject([{ admission: "pending" }]);
  });
  it(provider + " 已交任务服务的输入只接收一次，切换后迟到的回执不恢复任务", async () => {
    const { A, B, send, state } = await groupDraftFixture(provider);
    A.task.submitBotGroupInput.mockImplementationOnce(async ({ commandId }) => {
      expect((await send(B, "/new"))[0]?.text).toContain("草稿");
      return {
        status: "accepted",
        commandId,
        result: { type: "inputAccepted", inputId: commandId, delivery: "startNow" },
      };
    });
    await send(A, "already accepted");
    expect(A.task.submitBotGroupInput).toHaveBeenCalledOnce();
    expect(A.task.stopGeneration).not.toHaveBeenCalled();
    expect(A.task.deleteTask).not.toHaveBeenCalled();
    expect((await state()).activeTaskId).toBeNull();
    expect(Object.values((await state()).group!.inputs!)).toMatchObject([{ admission: "pending" }]);
  });
}

// OW-P110：轮询控制命令在准备阶段跨过停用/重启用时，不得执行副作用，也不得在 state.polling.pending 留下悬挂占位。
for (const provider of ["telegram", "weixin"] as const) {
  const deliverPolled = (h: ReturnType<typeof host>, config: BotConfig, id: number, text: string) =>
    provider === "weixin"
      ? h.weixin.processProviderCallback(
          "weixin",
          {
            botId: config.id,
            messages: [{ id: String(id), from: member, text, context_token: "fixture" }],
          },
          config,
        )
      : h.cursor.processProviderCallback(
          "telegram",
          {
            botId: config.id,
            update: {
              update_id: id,
              message: {
                message_id: id,
                from: { id: 17 },
                chat: { type: "private", id: 17 },
                text,
              },
            },
          },
          config,
          { queueFingerprint: "fixture-queue", onFirstBinding: () => {} },
        );

  it.each(["disabled", "reenabled"] as const)(
    provider + " /stop 准备期间 %s 不停止任务且不残留 pending 占位",
    async (change) => {
      const config = polledBot(provider);
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({
        version: 3,
        bots: {
          [config.id]: {
            ...existing(config),
            ...(provider === "weixin" ? { weixinActivatedAt: 1, privateRecipientId: member } : {}),
          },
        },
      });
      const A = host(a),
        B = host(b);
      let tripped = false;
      const readProjectsOrig = A.readProjects.getMockImplementation();
      A.readProjects.mockImplementation(async (target) => {
        const projects = await readProjectsOrig!(target);
        if (!tripped) {
          tripped = true;
          const off = await B.service.saveBot({
            previous: config,
            bot: { ...config, enabled: false },
          });
          if (change === "reenabled") {
            await B.service.saveBot({ previous: off, bot: { ...off, enabled: true } });
          }
        }
        return projects;
      });
      const result = await deliverPolled(A, config, 801, "/stop");
      expect(tripped).toBe(true);
      expect(A.task.stopGeneration).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(result.status).toBe(409);
      expect((await a.readState()).polling?.[config.id]?.pending ?? {}).toEqual({});
    },
  );

  it(
    provider + " /reply 准备期间被另一窗口停用不修改 replyMode 且不残留 pending 占位",
    async () => {
      const config = { ...polledBot(provider), replyMode: "summary_changes" as const };
      await a.writeConfig({ version: 3, bots: [config] });
      await a.writeState({
        version: 3,
        bots: {
          [config.id]: {
            ...existing(config),
            ...(provider === "weixin" ? { weixinActivatedAt: 1, privateRecipientId: member } : {}),
          },
        },
      });
      const A = host(a),
        B = host(b);
      let tripped = false;
      const readProjectsOrig = A.readProjects.getMockImplementation();
      A.readProjects.mockImplementation(async (target) => {
        const projects = await readProjectsOrig!(target);
        if (!tripped) {
          tripped = true;
          await B.service.saveBot({ previous: config, bot: { ...config, enabled: false } });
        }
        return projects;
      });
      const result = await deliverPolled(A, config, 802, "/reply full");
      expect(tripped).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.status).toBe(409);
      const saved = (await a.readConfig()).bots.find((item) => item.id === config.id);
      expect(saved).toMatchObject({ enabled: false, replyMode: "summary_changes" });
      expect((await a.readState()).polling?.[config.id]?.pending ?? {}).toEqual({});
    },
  );
}

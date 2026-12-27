import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotActor, BotConfig, BotContextState, ZCodeStreamEvent } from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { BOTS_STATE_FILE, createDefaultBotCommands } from "../src/bots/config.js";
import { getBotConversationKey } from "../src/bots/groupSessions.js";
import { BotsRepo } from "../src/bots/repo.js";
import { createTelegramChannelRuntime } from "../src/bots/telegramChannelRuntime.js";
import { createWeixinChannelRuntime } from "../src/bots/weixinChannelRuntime.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

// OW-P093：只截取 Host 交给轮询器的读写入口，不启动联网轮询。
vi.mock("../src/bots/telegramChannelRuntime.js", { spy: true });
vi.mock("../src/bots/weixinChannelRuntime.js", { spy: true });
const services: ReturnType<typeof createBotsService>[] = [];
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
function host(repo: BotsRepo) {
  const subscriptions: {
    taskId: string;
    listener: (event: ZCodeStreamEvent) => Promise<void> | void;
  }[] = [];
  const createTask = vi.fn(async () => ({ taskId: "fresh", workspacePath, provider: "glm" }));
  const sendPrompt = vi.fn(async (_input: { taskId: string; content: string }) => {});
  const task = {
    createTask,
    sendPrompt,
    respondPermission: vi.fn(async () => true),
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
  const service = createBotsService({
    repo,
    runStartupBackgroundTasks: false,
    credentialService: {
      load: async () => "fixture",
      save: vi.fn(),
      delete: vi.fn(),
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
    },
    projectService: {
      readProjects: vi.fn(async () => [project]),
      readTree: vi.fn(async () => ({ projects: [project], tasks: [] })),
      prepareSession: vi.fn(async () => ({
        workspacePath,
        projectId: project.id,
        additionalDirectories: [],
      })),
    } as never,
    modelSelectionService: {
      getView: vi.fn(async () => ({
        preferredSelection: selection,
        effectiveSelection: selection,
        providers: [],
      })) as never,
    },
    zcodeTaskService: task as unknown as IZCodeTaskService,
  });
  services.push(service);
  const inbound = (who: BotActor, text: string) =>
    service.handleInboundMessage({ botId: who.botId, actor: who, text });
  const cursor = vi.mocked(createTelegramChannelRuntime).mock.calls.at(-1)![0];
  const weixin = vi.mocked(createWeixinChannelRuntime).mock.calls.at(-1)![0];
  return { service, task, subscriptions, inbound, cursor, weixin };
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
      result: { message_id: 1 },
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

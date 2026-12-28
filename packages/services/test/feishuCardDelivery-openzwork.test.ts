import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotConfig, BotContextState, ZCodeStreamEvent } from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { createDefaultBotCommands } from "../src/bots/config.js";
import { getBotConversationKey } from "../src/bots/groupSessions.js";
import {
  createFeishuBotProvider,
  splitFeishuStreamingCardStates,
  countFeishuCardTaggedElements,
} from "../src/bots/providers/feishuProvider.js";
import type { BotStreamingReplyCardState } from "../src/bots/providers/types.js";
import { BotsRepo } from "../src/bots/repo.js";
import { setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

// OW-P092：核对实际序列化的请求和持久回执，避免只断言逻辑投递次数。
type Write = { url: string; method: string; bytes: number; uuid?: string; text: string[] };
const chatId = "oc_test";
const taskId = "task";
const senderId = "ou_member";
const messageId = "om_source";
const workspacePath = "/workspace";
let root: string;
let service: ReturnType<typeof createBotsService>;
let writes: Write[];
const visible = new Map<string, string[]>();
const loadCredential = vi.fn<() => Promise<string | null>>();
const getTaskSnapshot = vi.fn<() => Promise<unknown>>();
let rejectAt: number;
let emit: (event: ZCodeStreamEvent) => Promise<void> | void;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bot-cards-"));
  setDataBaseDir(root);
  writes = [];
  visible.clear();
  loadCredential.mockReset().mockResolvedValue("fixture");
  getTaskSnapshot.mockReset().mockResolvedValue(null);
  rejectAt = -1;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/tenant_access_token/internal"))
      return Response.json({ code: 0, tenant_access_token: "fixture" });
    if (url.includes("/reactions")) return Response.json({ code: 0, data: { reaction_id: "r" } });
    const body = String(init.body);
    const request = JSON.parse(body);
    const card = JSON.parse(request.content);
    writes.push({
      url,
      method: init.method!,
      bytes: Buffer.byteLength(body),
      uuid: request.uuid,
      text: card.body.elements.map(
        (item: { content?: string; elements?: { content: string }[] }) =>
          item.content ?? item.elements?.[0]?.content,
      ),
    });
    if (writes.length === rejectAt) return Response.json({ code: 230025, msg: "fixture refusal" });
    const id =
      init.method === "PATCH" ? new URL(url).pathname.split("/").at(-1)! : "om_" + writes.length;
    visible.set(id, writes.at(-1)!.text);
    return Response.json({ code: 0, data: { message_id: id } });
  });
});
afterEach(async () => {
  await service?.disposeAllAndWait();
  vi.unstubAllGlobals();
  setDataBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

describe.each(["feishu", "lark"] as const)("%s 卡片投递", (provider) => {
  const bot: BotConfig = {
    id: "bot",
    name: "fixture",
    provider,
    enabled: true,
    credentialRef: "ref",
    feishuAppId: "fixture",
    providerUserId: "ou_owner",
    allowedWorkspaces: ["*"],
    allowedCommands: createDefaultBotCommands(),
    currentOptions: {},
    replyMode: "streaming_card",
  };
  const adapter = createFeishuBotProvider({ loadCredential: async () => "fixture" });
  // OW-P117：记录渠道实际收到的删除目标。两个入口的先后顺序由回执控制。
  function typingTransport(
    remove?: (attempt: number) => Promise<Response>,
    sameId = false,
    create?: (attempt: number) => Promise<Response>,
  ) {
    const deleted: string[] = [];
    let created = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/tenant_access_token/internal"))
        return Response.json({ code: 0, tenant_access_token: "fixture" });
      if (!url.includes("/reactions")) throw new Error("unexpected request");
      if (init.method === "POST") {
        created++;
        if (create) return create(created);
        return Response.json({
          code: 0,
          data: { reaction_id: sameId ? "shared" : String(created) },
        });
      }
      if (init.method !== "DELETE") throw new Error("unexpected method");
      deleted.push(new URL(url).pathname.split("/").at(-1)!);
      return remove ? remove(deleted.length) : Response.json({ code: 0 });
    });
    return { deleted, created: () => created };
  }

  // OW-P117：先由入站消息创建表情，再由长任务接管。旧删除、重投与任务终态独立到达。
  it.each(["same-id", "rejected", "distinct-id"])(
    "OW-P117：首轮删除未完成时，空闲重投不遗留接管表情（%s）",
    async (mode) => {
      const target = { providerUserId: senderId, providerMessageId: "idle-" + mode };
      const deleting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const late = Promise.withResolvers<void>();
      const transport = typingTransport(
        async (attempt) => {
          if (attempt === 1) {
            deleting.resolve();
            await release.promise;
          }
          return Response.json({ code: 0 });
        },
        false,
        async (attempt) => {
          if (attempt === 2 && mode === "rejected") return Response.json({}, { status: 503 });
          if (attempt === 3) await late.promise;
          const id = attempt === 1 || (attempt === 2 && mode === "same-id") ? "first" : "fresh";
          return Response.json({ code: 0, data: { reaction_id: id } });
        },
      );
      await adapter.sendTyping!(bot, target);
      const old = adapter.stopTyping!(bot, target);
      let takeover: Promise<void> | undefined;
      try {
        await deleting.promise;
        const replay = adapter.sendTyping!(bot, target);
        if (mode === "rejected") await expect(replay).rejects.toThrow(/503/);
        else await replay;
        takeover = adapter.startTyping!(bot, target);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const stop = adapter.stopTyping!(bot, target);
        release.resolve();
        await Promise.all([old, stop]);
      } finally {
        release.resolve();
        late.resolve();
        await Promise.all([old, takeover]);
      }
      expect(transport.created()).toBe(2);
      expect(transport.deleted).toEqual(mode === "distinct-id" ? ["first", "fresh"] : ["first"]);
    },
  );

  it("OW-P117：重投返回旧编号时，仍运行的任务在旧删除成功后恢复提示", async () => {
    const target = { providerUserId: senderId, providerMessageId: "live-overlap" };
    const release = Promise.withResolvers<void>();
    const transport = typingTransport(
      async (attempt) => {
        if (attempt === 1) await release.promise;
        return Response.json({ code: 0 });
      },
      false,
      async (attempt) =>
        Response.json({ code: 0, data: { reaction_id: attempt < 3 ? "first" : "live" } }),
    );
    await adapter.sendTyping!(bot, target);
    const old = adapter.stopTyping!(bot, target);
    try {
      await adapter.sendTyping!(bot, target);
      const live = adapter.startTyping!(bot, target);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect.soft(transport.created()).toBe(2);
      release.resolve();
      await Promise.all([old, live]);
      expect(transport.created()).toBe(3);
      expect(transport.deleted).toEqual(["first"]);
    } finally {
      release.resolve();
      await old;
      await adapter.stopTyping!(bot, target);
    }
    expect(transport.deleted).toEqual(["first", "live"]);
  });

  it.each([
    { mode: "same-id", posts: 3, terminalId: "3" },
    { mode: "distinct-id", posts: 2, terminalId: "2" },
    { mode: "failed-delete", posts: 2, terminalId: "1" },
  ])(
    "OW-P117：读完重投正文前旧删除已返回，接管和收尾只使用有效表情（$mode）",
    async ({ mode, posts, terminalId }) => {
      const target = { providerUserId: senderId, providerMessageId: "late-body-" + mode };
      const reading = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const transport = typingTransport(
        async (attempt) => {
          if (attempt === 1) {
            await reading.promise;
            if (mode === "failed-delete") return Response.json({}, { status: 503 });
          }
          return Response.json({ code: 0 });
        },
        false,
        async (attempt) => {
          const id = attempt === 2 && mode !== "distinct-id" ? "1" : String(attempt);
          const response = Response.json({ code: 0, data: { reaction_id: id } });
          if (attempt === 2) {
            // 渠道已返回响应头，只暂停正文读取，让旧删除先完成。
            const read = response.text.bind(response);
            response.text = async () => {
              reading.resolve();
              await resume.promise;
              return read();
            };
          }
          return response;
        },
      );
      await adapter.sendTyping!(bot, target);
      const old = adapter.stopTyping!(bot, target);
      const replay = adapter.sendTyping!(bot, target);
      try {
        if (mode === "failed-delete") await expect(old).rejects.toThrow(/503/);
        else await old;
      } finally {
        resume.resolve();
        await replay;
      }
      await adapter.startTyping!(bot, target);
      expect.soft(transport.created()).toBe(posts);
      await adapter.stopTyping!(bot, target);
      expect(transport.deleted).toEqual(["1", terminalId]);
    },
  );

  it.each([false, true])(
    "OW-P117：创建回执晚于任务收尾时只清理不再需要的表情（再次接管 %s）",
    async (resume) => {
      const target = { providerUserId: senderId, providerMessageId: "late-create-" + resume };
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const transport = typingTransport(undefined, false, async () => {
        entered.resolve();
        await release.promise;
        return Response.json({ code: 0, data: { reaction_id: "late" } });
      });
      const creating = adapter.startTyping!(bot, target);
      let resumed: Promise<void> | undefined;
      try {
        await entered.promise;
        await adapter.stopTyping!(bot, target);
        if (resume) {
          let returned = false;
          resumed = adapter.startTyping!(bot, target).then(() => {
            returned = true;
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect.soft(returned).toBe(true);
        }
      } finally {
        release.resolve();
        await Promise.all([creating, resumed]);
      }
      expect(transport.created()).toBe(1);
      expect(transport.deleted).toEqual(resume ? [] : ["late"]);
      await adapter.stopTyping!(bot, target);
      expect(transport.deleted).toEqual(["late"]);
    },
  );

  it.each(["success", "http", "business", "network"])(
    "OW-P117：两个清理入口共用 Typing 删除结果，失败后仍可重试（%s）",
    async (outcome) => {
      const target = { providerUserId: senderId, providerMessageId: "cleanup-" + outcome };
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const transport = typingTransport(async (attempt) => {
        if (attempt === 1) {
          entered.resolve();
          await release.promise;
          if (outcome === "network") throw new Error("offline");
          if (outcome === "http") return Response.json({}, { status: 503 });
          if (outcome === "business") return Response.json({ code: 1 });
        }
        return Response.json({ code: 0 });
      });
      await adapter.sendTyping!(bot, target);
      const first = adapter.stopTyping!(bot, target);
      await entered.promise;
      const second = adapter.stopTyping!({ ...bot }, { ...target });
      const settled = Promise.allSettled([first, second]);
      release.resolve();
      const expected = outcome === "success" ? "fulfilled" : "rejected";
      expect.soft((await settled).map((r) => r.status)).toEqual([expected, expected]);
      expect.soft(transport.deleted).toEqual(["1"]);
      await adapter.stopTyping!(bot, target);
      await adapter.stopTyping!(bot, target);
      expect(transport.deleted).toEqual(outcome === "success" ? ["1"] : ["1", "1"]);
    },
  );

  it("OW-P117：读取凭据时就合并清理，暂时拿不到凭据不丢失表情", async () => {
    const target = { providerUserId: senderId, providerMessageId: "credential-delay" };
    const transport = typingTransport();
    const pending = Promise.withResolvers<string | null>();
    const read = vi.fn(async () => "fixture" as string | null);
    const provider = createFeishuBotProvider({ loadCredential: read });
    await provider.sendTyping!(bot, target);
    read.mockClear().mockImplementationOnce(() => pending.promise);
    const cleanup = Promise.all([
      provider.stopTyping!(bot, target),
      provider.stopTyping!(bot, target),
    ]);
    pending.resolve(null);
    await cleanup;
    expect.soft(read).toHaveBeenCalledTimes(1);
    expect.soft(transport.deleted).toEqual([]);
    await provider.stopTyping!(bot, target);
    expect(transport.deleted).toEqual(["1"]);
  });

  it.each(["success", "failure"])(
    "OW-P117：旧删除迟到不影响同一消息上新建表情（%s）",
    async (outcome) => {
      const target = { providerUserId: senderId, providerMessageId: "redelivery-" + outcome };
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const transport = typingTransport(async (attempt) => {
        if (attempt === 1) {
          entered.resolve();
          await release.promise;
          if (outcome === "failure") throw new Error("old request failed");
        }
        return Response.json({ code: 0 });
      });
      await adapter.sendTyping!(bot, target);
      const previous = adapter.stopTyping!(bot, target);
      try {
        await entered.promise;
        await adapter.sendTyping!(bot, target);
        expect.soft(transport.created()).toBe(2);
      } finally {
        release.resolve();
        if (outcome === "failure") await expect(previous).rejects.toThrow("old request failed");
        else await previous;
      }
      await adapter.stopTyping!(bot, target);
      expect(transport.deleted).toEqual(["1", "2"]);
      await adapter.sendTyping!(bot, target);
      await adapter.stopTyping!(bot, target);
      expect(transport.deleted).toEqual(["1", "2", "3"]);
    },
  );

  it("OW-P117：即使表情编号相同，不同账号、接收代次、机器人和原消息也独立清理", async () => {
    const transport = typingTransport(undefined, true);
    const target = { providerUserId: senderId, providerMessageId: "scope" };
    const variants: BotConfig[] = [
      bot,
      { ...bot, id: "other" },
      { ...bot, provider: provider === "feishu" ? "lark" : "feishu" },
      { ...bot, feishuAppId: "other-app" },
      { ...bot, credentialRef: "other-ref" },
      { ...bot, providerUserId: "other-user" },
      { ...bot, inboundGeneration: "next" },
    ];
    const pairs = variants.map((item) => ({ item, target }));
    pairs.push({ item: bot, target: { ...target, providerMessageId: "other-message" } });
    for (const pair of pairs) await adapter.sendTyping!(pair.item, pair.target);
    expect.soft(transport.created()).toBe(pairs.length);
    await Promise.all(pairs.map((pair) => adapter.stopTyping!(pair.item, pair.target)));
    expect(transport.deleted).toHaveLength(pairs.length);
  });

  it.each([true, false])(
    "OW-P117：删除在途时按平台返回的表情编号判断是否复用（同号 %s）",
    async (sameId) => {
      const target = { providerUserId: senderId, providerMessageId: "overlap-" + sameId };
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const transport = typingTransport(async (attempt) => {
        if (attempt === 1) {
          entered.resolve();
          await release.promise;
        }
        return Response.json({ code: 0 });
      }, sameId);
      await adapter.sendTyping!(bot, target);
      const first = adapter.stopTyping!(bot, target);
      let next: Promise<void> | undefined;
      try {
        await entered.promise;
        await adapter.sendTyping!(bot, target);
        next = adapter.stopTyping!(bot, target);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(transport.created()).toBe(2);
        expect(transport.deleted).toEqual(sameId ? ["shared"] : ["1", "2"]);
      } finally {
        release.resolve();
        await Promise.all([first, next]);
      }
    },
  );

  const key = getBotConversationKey({ botId: bot.id, chatType: "group", chatId });
  const state = (text: string): BotStreamingReplyCardState => ({
    providerUserId: "ou_owner",
    locale: "zh-CN",
    status: "running",
    blocks: [{ type: "message", text }],
  });
  const base = { taskId, inputId: "input", traceId: "input" };
  async function start(group: boolean) {
    const repo = new BotsRepo();
    const config = { version: 3 as const, bots: [bot] };
    await repo.writeConfig(config);
    const context: BotContextState = {
      botId: bot.id,
      workspacePath,
      hostId: "local",
      activeTaskId: taskId,
      mode: "task",
      updatedAt: 1,
    };
    if (group)
      context.group = {
        chatId,
        name: "test",
        enabled: true,
        ownerId: "ou_owner",
        authorizationId: "v",
        currentOptions: {},
        taskIds: [taskId],
        inputs: {
          input: {
            taskId,
            admission: "accepted",
            source: {
              botId: bot.id,
              provider,
              authorizationId: "v",
              appId: bot.feishuAppId,
              chatId,
              messageId,
              senderId,
              senderName: "M",
              contentParts: [
                {
                  type: "channelMention",
                  channel: provider,
                  entityType: "user",
                  targetId: senderId,
                  idType: "open_id",
                  refId: "ref",
                  name: "M",
                },
              ],
            },
          },
        },
      };
    await repo.writeState({ version: 3, bots: { [group ? key : bot.id]: context } });
    service = createBotsService({
      repo,
      runStartupBackgroundTasks: false,
      credentialService: {
        load: loadCredential,
        save: vi.fn(),
        delete: vi.fn(),
        inspectStore: vi.fn(),
        recoverStore: vi.fn(),
      },
      projectService: { readProjects: async () => [], readTree: vi.fn(), prepareSession: vi.fn() },
      modelSelectionService: { getView: vi.fn() },
      zcodeTaskService: {
        listDeletedTaskIds: async () => [],
        listTasks: async () => [{ taskId, status: "completed" }],
        getTaskSnapshot,
        onDynamicTaskEvent: () => (listener: typeof emit) => {
          emit = listener;
          return { dispose() {} };
        },
        submitBotGroupInput: async ({ commandId }: { commandId: string }) => ({
          commandId,
          status: "accepted",
          result: { type: "inputAccepted", inputId: commandId, delivery: "startNow" },
        }),
      } as unknown as IZCodeTaskService,
    });
    if (!group) await service.saveConfig(config);
    return repo;
  }
  it.each([1899, 1900, 1901, 2000])("结构化正文和原生提醒各仅投递一次，长度 %i", async (n) => {
    await start(true);
    for (const mention of [false, true]) {
      const text = "中".repeat(n - (mention ? 2 : 0));
      const request = {
        taskId,
        inputId: "input",
        workspacePath,
        toolCallId: String(mention),
        parts: [
          { type: "text" as const, text },
          ...(mention ? [{ type: "mention" as const, refId: "ref" }] : []),
        ],
      };
      const result = await service.replyToChannel!(request);
      expect(result.status).toBe("sent");
      expect(await service.replyToChannel!(request)).toEqual(result);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.url).toMatch(/\/messages\/om_source\/reply$/u);
      expect(writes[0]!.text).toEqual([text + (mention ? "<at id=ou_member></at>" : "")]);
      writes.length = 0;
    }
    await expect(
      service.replyToChannel!({
        taskId,
        inputId: "input",
        workspacePath,
        toolCallId: "bad",
        parts: [
          { type: "text", text: "中".repeat(1999) },
          { type: "mention", refId: "ref" },
        ],
      }),
    ).rejects.toThrow(/2000/u);
    expect(writes).toHaveLength(0);
  });
  it("普通卡片按字素切分，逐张编码不损坏，提醒只出现一次", async () => {
    for (const emoji of ["🙂", "👍🏽", "👩‍💻", "e\u0301", "🇨🇳"]) {
      const text = "中".repeat(1899) + emoji + "尾";
      writes.length = 0;
      await adapter.send(bot, {
        botId: bot.id,
        provider,
        providerUserId: chatId,
        text,
        mentionedUserIds: [senderId],
      });
      expect(writes).toHaveLength(2);
      expect(writes[0]!.text[0]).toBe("<at id=ou_member></at>");
      expect(writes[1]!.text).toEqual([emoji + "尾"]);
      expect(writes.map((w) => Buffer.from(w.text.at(-1)!).toString()).join("")).toBe(text);
    }
  });
  it("群回传跨两层分段，明确失败后只补发失败段", async () => {
    const repo = await start(true);
    const actor = {
      botId: bot.id,
      provider,
      providerUserId: senderId,
      chatType: "group" as const,
      chatId,
      providerMessageId: "om_next",
    };
    await service.handleInboundMessage({ botId: bot.id, actor, mentionedBot: true, text: "test" });
    const group = (await repo.readState()).bots[key]!.group!;
    const inputId = Object.keys(group.inputs!).find((id) => id !== "input")!;
    const run = { taskId, inputId, traceId: inputId };
    await emit({ ...run, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    const text = "中".repeat(1899) + "👍🏽" + "文".repeat(1596) + "🙂尾";
    await emit({ ...run, type: "agent_message_chunk", content: text } as ZCodeStreamEvent);
    rejectAt = 2;
    await emit({ ...run, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    const deliveries = Object.values((await repo.readState()).bots[key]!.group!.deliveries!);
    expect(deliveries.map((d) => d.status)).toEqual(["sent", "failed", "sent"]);
    expect(writes.map((w) => Buffer.from(w.text.at(-1)!).toString()).join("")).toBe(text);
    expect(writes.every((w) => w.url.endsWith("/om_next/reply"))).toBe(true);
    expect(writes.flatMap((w) => w.text).filter((t) => t.includes("<at "))).toEqual([
      "<at id=ou_member></at>",
    ]);
    const retry = await service.resendGroupResult!({
      botId: bot.id,
      chatId,
      deliveryId: deliveries[1]!.id,
    });
    expect(retry.status).toBe("sent");
    expect(writes).toHaveLength(4);
    expect(writes[3]).toEqual(writes[1]);
  });
  it("流式更新保留已封存前缀，完成时只更新末卡", async () => {
    await start(false);
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    const first = "字".repeat(12000);
    await emit({ ...base, type: "agent_message_chunk", content: first } as ZCodeStreamEvent);
    expect(writes.map((w) => w.method)).toEqual(["POST", "POST"]);
    await emit({ ...base, type: "agent_message_chunk", content: "追加🙂" } as ZCodeStreamEvent);
    await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    expect(writes.at(-1)!.method).toBe("PATCH");
    expect(writes.slice(2).every((w) => w.url.endsWith("/om_2"))).toBe(true);
    expect(writes[0]!.text[0]! + writes.at(-1)!.text[0]!).toBe(first + "追加🙂");
    expect(writes.at(-1)!.text.at(-1)).toContain("已完成");
    expect(writes.every((w) => w.bytes <= 30000)).toBe(true);
  });
  it("创建和更新按实际请求计量，含转义、换行和工具摘要", async () => {
    for (const [text, expectedCards] of [
      ["字".repeat(9000), 1],
      ["a".repeat(12000), 1],
      ["字".repeat(12000), 2],
      ['\\"\n🙂'.repeat(3700), 3],
    ] as const) {
      writes.length = 0;
      const parts = splitFeishuStreamingCardStates(state(text));
      expect(parts).toHaveLength(expectedCards);
      for (const part of parts) {
        const handle = await adapter.createStreamingReplyCard!(bot, part);
        await adapter.updateStreamingReplyCard!(bot, handle!, part);
      }
      expect(writes.every((w) => w.bytes <= 30000)).toBe(true);
      expect(
        parts
          .flatMap((p) => p.blocks)
          .map((b) => (b.type === "message" ? b.text : ""))
          .join(""),
      ).toBe(text);
    }
    const summaries = Array.from({ length: 160 }, (_, i) => String(i) + "摘".repeat(100));
    const parts = splitFeishuStreamingCardStates({
      ...state(""),
      blocks: [{ type: "tools", summaries }],
    });
    expect(parts.length).toBeGreaterThan(1);
    expect(
      parts.flatMap((p) => p.blocks.flatMap((b) => (b.type === "tools" ? b.summaries : []))),
    ).toEqual(summaries);
    for (const part of parts) await adapter.createStreamingReplyCard!(bot, part);
    expect(writes.every((w) => w.bytes <= 30000)).toBe(true);
  });
  it("流式正文从短卡增长到跨卡，更新原卡后只新建尾段", async () => {
    await start(false);
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    await emit({ ...base, type: "agent_message_chunk", content: "开头" } as ZCodeStreamEvent);
    const rest = "👍🏽".repeat(4400) + " 结尾";
    await emit({ ...base, type: "agent_message_chunk", content: rest } as ZCodeStreamEvent);
    await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    expect(writes.slice(0, 3).map((w) => w.method)).toEqual(["POST", "PATCH", "POST"]);
    expect(writes[1]!.url).toMatch(/\/om_1$/u);
    expect(writes[1]!.text).toHaveLength(1);
    expect(writes[1]!.text[0]!.endsWith("👍🏽")).toBe(true);
    expect(writes[1]!.text[0]! + writes.at(-1)!.text[0]!).toBe("开头" + rest);
    expect(writes.every((w) => w.bytes <= 30000)).toBe(true);
  });
  it("超长工具摘要封存后更新工具状态，末段仍保留且不重复", async () => {
    await start(false);
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    const title = "工".repeat(12000);
    await emit({
      ...base,
      type: "tool_call",
      toolId: "tool",
      kind: "tool",
      title,
    } as ZCodeStreamEvent);
    expect(writes.map((w) => w.method)).toEqual(["POST", "POST"]);
    await emit({
      ...base,
      type: "tool_call_update",
      toolId: "tool",
      status: "completed",
      title: "更新",
    } as ZCodeStreamEvent);
    await emit({ ...base, type: "agent_message_chunk", content: "后续" } as ZCodeStreamEvent);
    await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    expect(writes.slice(2).every((w) => w.method === "PATCH" && w.url.endsWith("/om_2"))).toBe(
      true,
    );
    expect((writes[0]!.text[0]! + writes.at(-1)!.text[0]!).endsWith(title)).toBe(true);
    expect(writes.at(-1)!.text[1]).toBe("后续");
    expect(writes.every((w) => w.bytes <= 30000)).toBe(true);
  });
  it("第二张明确失败，终态保留失败提示与全文重发", async () => {
    await start(false);
    const text = "中".repeat(12000);
    rejectAt = 2;
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    await emit({ ...base, type: "agent_message_chunk", content: text } as ZCodeStreamEvent);
    await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    const info = (await service.getStatus()).botRuntime[0]!;
    expect(info.deliveryError).toContain("230025");
    expect(info.deliveryRetryId).toBeTruthy();
    const before = writes.length;
    await service.retryPrivateDelivery!({ botId: bot.id, deliveryId: info.deliveryRetryId! });
    expect(
      writes
        .slice(before)
        .flatMap((w) => w.text)
        .join(""),
    ).toBe(text);
    expect((await service.getStatus()).botRuntime[0]!.deliveryRetryId).toBeUndefined();
  });
  // OW-P092：只有真正写入并收到回执，才能封存前缀或清除用户的重发入口。
  it("首卡封存缺少配置时不发完成尾卡，保留全文供用户重发", async () => {
    await start(false);
    const rest = "a".repeat(28800) + "尾";
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    await emit({ ...base, type: "agent_message_chunk", content: "开头" } as ZCodeStreamEvent);
    await emit({ ...base, type: "agent_message_chunk", content: rest } as ZCodeStreamEvent);
    getTaskSnapshot.mockImplementationOnce(async () => {
      loadCredential.mockResolvedValueOnce(null);
      return null;
    });
    const finish = { ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent;
    await emit(finish);
    await emit(finish);
    expect(writes.map((w) => w.method)).toEqual(["POST"]);
    expect([...visible.values()]).toEqual([["开头", expect.stringContaining("运行中")]]);
    const info = (await service.getStatus()).botRuntime[0]!;
    expect(info.deliveryError).toMatch(/credentials unavailable/i);
    expect(info.deliveryRetryId).toBeTruthy();
    await service.retryPrivateDelivery!({ botId: bot.id, deliveryId: info.deliveryRetryId! });
    expect(
      writes
        .slice(1)
        .flatMap((w) => w.text)
        .join(""),
    ).toBe("开头" + rest);
    expect((await service.getStatus()).botRuntime[0]!.deliveryRetryId).toBeUndefined();
  });
  it("创建和重发都缺少配置时，保持同一重发入口直至实际发送成功", async () => {
    await start(false);
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    loadCredential.mockResolvedValue(null);
    await emit({ ...base, type: "agent_message_chunk", content: "待重发" } as ZCodeStreamEvent);
    await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
    const info = (await service.getStatus()).botRuntime[0]!;
    expect(info.deliveryRetryId).toBeTruthy();
    const retry = () =>
      service.retryPrivateDelivery!({ botId: bot.id, deliveryId: info.deliveryRetryId! });
    await expect(retry()).rejects.toThrow(/credentials unavailable/i);
    expect(writes).toHaveLength(0);
    expect((await service.getStatus()).botRuntime[0]).toMatchObject({
      deliveryError: expect.stringMatching(/credentials unavailable/i),
      deliveryRetryId: info.deliveryRetryId,
    });
    loadCredential.mockResolvedValue("fixture");
    await retry();
    expect(writes.map((w) => w.method)).toEqual(["POST"]);
    expect([...visible.values()]).toEqual([["待重发"]]);
    const after = (await service.getStatus()).botRuntime[0]!;
    expect(after.deliveryRetryId).toBeUndefined();
    expect(after.deliveryError).toBeUndefined();
  });
  it.each(["    return 42", "\n    return 42", "\n\n    const n = 1;  "])(
    "变更摘要不改变跨卡正文 %j",
    async (tail) => {
      await start(false);
      const [first] = splitFeishuStreamingCardStates(state("x".repeat(30000)));
      const block = first!.blocks[0]!;
      if (block.type !== "message") throw new Error("缺少首段正文");
      const original = block.text + tail;
      getTaskSnapshot.mockResolvedValue({
        messages: [{ role: "assistant", turnIndex: 1 }],
        fileChanges: [
          {
            turnIndex: 1,
            snapshots: [{ path: "test.ts", beforeContent: "", afterContent: "ok", writeCount: 1 }],
          },
        ],
      });
      const body = () => [...visible.values()].map((elements) => elements[0]).join("");
      await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
      await emit({ ...base, type: "agent_message_chunk", content: original } as ZCodeStreamEvent);
      expect(visible.size).toBe(2);
      expect(body()).toBe(original);
      await emit({ ...base, type: "task_complete", stopReason: "end_turn" } as ZCodeStreamEvent);
      expect(body().startsWith(original + "\n\n变更摘要")).toBe(true);
      expect(writes.map((w) => w.method)).toEqual(["POST", "POST", "PATCH"]);
    },
  );
  it("工具错误及命令摘要在截断两侧保持完整字素", async () => {
    await start(false);
    const input = { command: "a".repeat(59) + "👍🏽" + "x".repeat(60) + "🙂" + "b".repeat(30) };
    await emit({ ...base, type: "task_run_started", startedAt: 1 } as ZCodeStreamEvent);
    await emit({
      ...base,
      type: "tool_call",
      toolId: "cmd",
      kind: "tool",
      title: "执行",
      input,
    } as ZCodeStreamEvent);
    await emit({
      ...base,
      type: "tool_call_update",
      toolId: "cmd",
      status: "failed",
      error: "A".repeat(156) + "🙂结束！",
    } as ZCodeStreamEvent);
    const summary = writes.at(-1)!.text[0]!;
    expect(Buffer.from(summary).toString()).toBe(summary);
    expect(summary).toContain("A".repeat(156) + "...");
    expect(summary).toContain("a".repeat(59) + " ... " + "b".repeat(30));
  });
  it("跳过分段的超限创建和更新都在发请求前失败", async () => {
    const oversized = state("字".repeat(12000));
    await expect(adapter.createStreamingReplyCard!(bot, oversized)).rejects.toMatchObject({
      deliveryRejected: true,
    });
    await expect(
      adapter.updateStreamingReplyCard!(bot, { providerMessageId: "om_1" }, oversized),
    ).rejects.toMatchObject({ deliveryRejected: true });
    expect(writes).toEqual([]);
  });
  it("短块仍受 180 元素预算约束", () => {
    for (const status of ["running", "completed"] as const)
      for (const [n, count] of [
        [179, 1],
        [180, 2],
        [360, 3],
      ] as const) {
        const blocks = Array.from({ length: n }, (_, i) => ({
          type: "message" as const,
          text: String(i),
        }));
        const parts = splitFeishuStreamingCardStates({ ...state(""), status, blocks });
        expect(parts).toHaveLength(count);
        expect(parts.flatMap((p) => p.blocks)).toEqual(blocks);
        expect(parts.every((p) => countFeishuCardTaggedElements(p) <= 180)).toBe(true);
      }
  });
});

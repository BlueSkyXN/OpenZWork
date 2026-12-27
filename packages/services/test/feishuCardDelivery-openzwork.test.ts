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
let rejectAt: number;
let emit: (event: ZCodeStreamEvent) => Promise<void> | void;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bot-cards-"));
  setDataBaseDir(root);
  writes = [];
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
    return Response.json({ code: 0, data: { message_id: "om_" + writes.length } });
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
        load: async () => "fixture",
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
        getTaskSnapshot: async () => null,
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

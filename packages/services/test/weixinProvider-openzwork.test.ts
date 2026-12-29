import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BotConfig } from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { createDefaultBotCommands } from "../src/bots/config.js";
import { fetchBotProviderJson } from "../src/bots/providers/providerRequest.js";
import { createWeixinBotProvider, getWeixinUpdates } from "../src/bots/providers/weixinProvider.js";
import { BotsRepo } from "../src/bots/repo.js";
import { setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

// OW-P103：合成原始字节，避免夹具先经过 JavaScript 数值转换而掩盖编号冲突。
const bot: BotConfig = {
  id: "weixin-fixture",
  name: "Weixin",
  enabled: true,
  provider: "weixin",
  credentialRef: "fixture-ref",
  allowedCommands: createDefaultBotCommands(),
  allowedWorkspaces: ["*"],
  currentOptions: {},
  replyMode: "assistant_changes",
};
const deps = { loadCredential: async () => "fixture" };
const first = "9007199254740992";
const second = "9007199254740993";

function getUpdates(raw: string) {
  vi.stubGlobal("fetch", async (input: string) => {
    expect(new URL(input).pathname).toBe("/ilink/bot/getupdates");
    return new Response(raw);
  });
  return getWeixinUpdates({ bot, deps, buf: "previous" });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createFixtureService(repo: BotsRepo) {
  return createBotsService({
    repo,
    runStartupBackgroundTasks: false,
    credentialService: {
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
      load: deps.loadCredential,
      save: vi.fn(),
      delete: vi.fn(),
    },
    projectService: {
      readProjects: vi.fn(async () => []),
      readTree: vi.fn(async () => ({ projects: [], tasks: [] })),
      prepareSession: vi.fn(),
    },
    modelSelectionService: { getView: vi.fn() },
    zcodeTaskService: {} as IZCodeTaskService,
  });
}

// OW-P105：直接检查 Provider，避免服务对可选提示的容错掩盖空响应异常。
it.each([
  [200, ""],
  [204, null],
  [200, "null"],
  [200, "{}"],
] as const)("输入配置 HTTP %i、正文 %j 无票据时不发送输入提示", async (status, body) => {
  const request = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal("fetch", request);
  const provider = createWeixinBotProvider(deps);
  await expect(provider.sendTyping!(bot, { providerUserId: "one" })).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});

it.each([false, true])("普通 /help 只回复一次，按票据发送输入提示（有票据 %s）", async (ticket) => {
  const root = await mkdtemp(join(tmpdir(), "weixin-typing-"));
  setDataBaseDir(root);
  const repo = new BotsRepo();
  const sent: string[] = [];
  const typing: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (input.endsWith("/getconfig"))
      return ticket
        ? Response.json({ typing_ticket: "fixture" })
        : new Response(null, { status: 204 });
    if (input.endsWith("/sendtyping")) typing.push(body);
    if (input.endsWith("/sendmessage")) sent.push(body.msg.item_list[0].text_item.text);
    return Response.json({ ret: 0 });
  });
  const service = createFixtureService(repo);
  try {
    await repo.writeConfig({ version: 3, bots: [bot] });
    await repo.writeState({
      version: 3,
      bots: {
        [bot.id]: {
          botId: bot.id,
          mode: "draft",
          hostId: "local",
          workspacePath: root,
          activeTaskId: null,
          privateBindingId: "bound",
          privateRecipientId: "one",
          weixinActivatedAt: 1,
          updatedAt: 1,
        },
      },
    });
    const result = await service.handleProviderCallbackResponse("weixin", {
      botId: bot.id,
      messages: [{ id: "help", from: "one", text: "/help" }],
    });
    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/\/(?:帮助|help)/u);
    if (ticket)
      await vi.waitFor(() =>
        expect(typing).toMatchObject([
          { ilink_user_id: "one", typing_ticket: "fixture", status: 1 },
        ]),
      );
    else expect(typing).toEqual([]);
  } finally {
    await service.disposeAllAndWait();
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  }
});

it("连续长编号各处理一次，数字与字符串重投去重，不同私聊用户相互独立", async () => {
  const batch = await getUpdates(`{"ret":0,"data":{"get_updates_buf":"next","msgs":[
    {"from_user_id":"one","message_id":${first},"text":"同文"},
    {"from_user_id":"one","message_id":${second},"text":"同文"},
    {"from_user_id":"one","message_id":"${second}","text":"重投"},
    {"from_user_id":"two","message_id":${first},"text":"同文"}
  ]}}`);
  expect(batch.buf).toBe("next");
  expect(batch.messages.map((m) => m.actor.providerMessageId)).toEqual([
    first,
    second,
    second,
    first,
  ]);
  const root = await mkdtemp(join(tmpdir(), "weixin-id-"));
  setDataBaseDir(root);
  const repo = new BotsRepo();
  const service = createFixtureService(repo);
  try {
    await repo.writeConfig({ version: 3, bots: [bot] });
    const handle = vi.spyOn(service, "handleInboundMessage").mockResolvedValue([]);
    for (const { actor, text } of batch.messages) {
      // 使用轮询 runtime 的转交形状，确认第二次 Provider 解析及服务去重。
      const result = await service.handleProviderCallbackResponse("weixin", {
        botId: bot.id,
        messages: [{ id: actor.providerMessageId, from: actor.providerUserId, text }],
      });
      expect(result.ok).toBe(true);
    }
    expect(
      handle.mock.calls.map(([m]) => [m.actor.providerUserId, m.actor.providerMessageId]),
    ).toEqual([
      ["one", first],
      ["one", second],
      ["two", first],
    ]);
  } finally {
    await service.disposeAllAndWait();
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["message_id", "id", "msgid", "msgId"])(
  "外层和两种内层的 %s 均保留整数原文",
  async (key) => {
    const { messages } = await getUpdates(`{"messages":[
    {"from":"one","text":"A","${key}":${second}},
    {"from":"one","msg":{"text":"B","${key}":${second}}},
    {"from":"one","message":{"text":"C","${key}":18446744073709551615}}
  ]}`);
    expect(messages.map((m) => m.actor.providerMessageId)).toEqual([
      second,
      second,
      "18446744073709551615",
    ]);
  },
);

it("保留字符串、零、安全整数、已有别名优先级和数值型业务判断", async () => {
  const { messages, buf } = await getUpdates(`{"updates":[
    {"from":"one","text":"A","message_id":"0007"},
    {"from":"one","text":"B","id":0},
    {"from":"one","text":"C","message_id":9007199254740991},
    {"from":"one","text":"D","id":${second},"message_id":"original"},
    {"from":"one","text":"E","id":"existing","message_id":${second}},
    {"from":"one","text":"F","message_id":${second},"message_type":2}
  ]}`);
  expect(buf).toBe("previous");
  expect(messages.map((m) => m.actor.providerMessageId)).toEqual([
    "0007",
    "0",
    "9007199254740991",
    "original",
    "existing",
  ]);
  await expect(getUpdates('{"ret":1,"errmsg":"rejected"}')).rejects.toThrow("rejected");
});

it("对象回调没有精确原文时不猜编号，其他来源的字符串及安全编号照常使用", () => {
  const provider = createWeixinBotProvider(deps);
  const messages = provider.parseCallback({
    botId: bot.id,
    messages: [
      { from: "one", text: "A", message_id: Number(second) },
      { from: "one", text: "B", id: Number(second) },
      { from: "one", text: "C", message_id: second },
      { from: "one", text: "D", msgid: 17 },
    ],
  });
  expect(messages.map((m) => m.actor.providerMessageId)).toEqual([
    undefined,
    undefined,
    second,
    "17",
  ]);
});

it("微信轮询读取原文时仍受 90 秒期限和外部取消信号约束", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    return new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      }),
    );
  });
  const cancel = new AbortController();
  const expired = expect(getWeixinUpdates({ bot, deps })).rejects.toThrow("90000ms");
  const cancelled = expect(getWeixinUpdates({ bot, deps, signal: cancel.signal })).rejects.toThrow(
    "disposed",
  );
  await vi.advanceTimersByTimeAsync(16000);
  cancel.abort(new Error("disposed"));
  await cancelled;
  await vi.advanceTimersByTimeAsync(74000);
  await expired;
});

it("通用 Provider JSON 解析保留其他渠道的数字类型", async () => {
  vi.stubGlobal(
    "fetch",
    async () => new Response(`{"message_id":${second},"id":${second},"count":3}`),
  );
  const { payload } = await fetchBotProviderJson("https://example.invalid/fixture");
  expect(payload).toEqual({ message_id: expect.any(Number), id: expect.any(Number), count: 3 });
});

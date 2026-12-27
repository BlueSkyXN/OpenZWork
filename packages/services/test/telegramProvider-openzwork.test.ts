import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BotConfig, BotOutboundMessage, ZCodeStreamEvent } from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { createDefaultBotCommands } from "../src/bots/config.js";
import { createTelegramBotProvider } from "../src/bots/providers/telegramProvider.js";
import { BotsRepo } from "../src/bots/repo.js";
import { setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

// OW-P102：只替换 HTTP 和审批业务，保留真实 Provider、回调去重及反馈失败边界。
const bot: BotConfig = {
  id: "telegram-fixture",
  name: "Telegram",
  provider: "telegram",
  enabled: true,
  credentialRef: "fixture-ref",
  allowedCommands: createDefaultBotCommands(),
  allowedWorkspaces: ["*"],
  currentOptions: {},
  replyMode: "assistant_changes",
};
const callback = {
  botId: bot.id,
  update: {
    callback_query: {
      id: "approval-1",
      from: { id: 7 },
      message: { message_id: 3, chat: { id: 7, type: "private" } },
      data: "zc:permission:abcdefghijklmnopqrstuvwx:1",
    },
  },
};
const result: BotOutboundMessage = {
  botId: bot.id,
  provider: "telegram",
  providerUserId: "7",
  text: "已处理",
};
const provider = createTelegramBotProvider({ loadCredential: async () => "fixture" });

function replies(failedMethod?: string, status = 200) {
  const calls: { method: string; text?: string; reply_markup?: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = new URL(url).pathname.split("/").at(-1)!;
    calls.push({ method, ...JSON.parse(String(init.body)) });
    if (method !== failedMethod) return Response.json({ ok: true, result: true });
    return Response.json({ ok: status !== 200, description: "synthetic rejection" }, { status });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["answerCallbackQuery", "editMessageReplyMarkup"])(
  "%s 拒绝时报告失败，不重试回调",
  async (method) => {
    for (const status of [403, 200]) {
      const calls = replies(method, status);
      await expect(provider.acknowledgeCallback!(bot, callback, result.text)).rejects.toThrow(
        method,
      );
      expect(calls.map((call) => call.method)).toEqual([
        "answerCallbackQuery",
        "editMessageReplyMarkup",
      ]);
    }
  },
);

it("普通消息无回调；成功的审批反馈只提示一次并清空原按钮", async () => {
  const calls = replies();
  await provider.acknowledgeCallback!(bot, { botId: bot.id }, result.text);
  expect(calls).toHaveLength(0);
  await provider.acknowledgeCallback!(bot, callback, result.text);
  expect(calls).toMatchObject([
    { method: "answerCallbackQuery", callback_query_id: "approval-1", text: result.text },
    { method: "editMessageReplyMarkup", message_id: 3, reply_markup: { inline_keyboard: [] } },
  ]);
});

it.each(["answerCallbackQuery", "editMessageReplyMarkup"])(
  "%s 反馈失败后重投同一审批，业务只执行一次",
  async (method) => {
    const calls = replies(method);
    const root = await mkdtemp(join(tmpdir(), "telegram-approval-"));
    setDataBaseDir(root);
    const repo = new BotsRepo();
    const service = createBotsService({
      repo,
      runStartupBackgroundTasks: false,
      credentialService: {
        inspectStore: vi.fn(),
        recoverStore: vi.fn(),
        load: async () => "fixture",
        save: vi.fn(),
        delete: vi.fn(),
      },
      projectService: { readProjects: vi.fn(), readTree: vi.fn(), prepareSession: vi.fn() },
      modelSelectionService: { getView: vi.fn() },
      zcodeTaskService: {} as IZCodeTaskService,
    });
    try {
      await repo.writeConfig({ version: 3, bots: [bot] });
      const approve = vi.spyOn(service, "handleInboundMessage").mockResolvedValue([result]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (let i = 0; i < 2; i++) {
        expect(await service.handleProviderCallbackResponse("telegram", callback)).toMatchObject({
          ok: true,
        });
      }
      expect(approve).toHaveBeenCalledTimes(1);
      expect(approve.mock.calls[0][0].text).toBe("/permission button:abcdefghijklmnopqrstuvwx:1");
      expect(calls.map((call) => call.method)).toEqual([
        "answerCallbackQuery",
        "editMessageReplyMarkup",
        "sendMessage",
      ]);
      expect(JSON.stringify(warn.mock.calls)).toContain(
        "provider callback acknowledge failed provider=telegram",
      );
    } finally {
      await service.disposeAllAndWait();
      setDataBaseDir(null);
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(["😀", "👍🏽", "🇨🇳", "👨‍👩‍👧‍👦", "e\u0301", "\r\n"])(
  "3900 码元切点保留完整字素 %s 和末段按钮",
  async (cluster) => {
    const calls = replies();
    const prefix = "前".repeat(3900 - cluster.length + 1);
    const text = prefix + cluster + "后".repeat(3901) + "  \n";
    await provider.send(bot, {
      ...result,
      text,
      selection: {
        id: "approval",
        title: "操作",
        action: "permission.respond",
        token: "abcdefghijklmnopqrstuvwx",
        options: [{ id: "approve", label: "同意" }],
      },
    });
    expect(calls[0].text).toBe(prefix);
    expect(calls[1].text?.startsWith(cluster)).toBe(true);
    expect(calls.map((call) => call.text).join("")).toBe(text);
    expect(calls.every((call) => call.text && call.text.length <= 3900)).toBe(true);
    expect(calls.slice(0, -1).every((call) => !call.reply_markup)).toBe(true);
    expect(calls.at(-1)?.reply_markup).toBeDefined();
  },
);

it("无法容纳的单个字素在投递前报错", async () => {
  const calls = replies();
  await expect(
    provider.send(bot, { ...result, text: "a".repeat(3900) + "e" + "\u0301".repeat(3900) }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

// OW-P104：从任务事件取得真正发出的按钮，业务确认、消息回执和重投分别控制。
async function approvalFixture() {
  const root = await mkdtemp(join(tmpdir(), "telegram-ownership-"));
  setDataBaseDir(root);
  const repo = new BotsRepo();
  await repo.writeConfig({ version: 3, bots: [{ ...bot, providerUserId: "7" }] });
  const taskId = "task-" + "长".repeat(90);
  await repo.writeState({
    version: 3,
    bots: {
      [bot.id]: {
        botId: bot.id,
        workspacePath: root,
        hostId: "local",
        mode: "task",
        activeTaskId: taskId,
        privateBindingId: "bound",
        updatedAt: 1,
      },
    },
  });
  const cards: string[][] = [];
  let fail = "";
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const method = new URL(input).pathname.split("/").at(-1);
    const body = JSON.parse(String(init.body));
    if (method === "sendMessage" && body.reply_markup) {
      cards.push(
        body.reply_markup.inline_keyboard.map(
          ([button]: [{ callback_data: string }]) => button.callback_data,
        ),
      );
    }
    if (fail && method === fail) {
      fail = "";
      return Response.json({ ok: false }, { status: 429 });
    }
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  let receive!: (event: ZCodeStreamEvent) => Promise<void> | void;
  const respond = vi.fn(async (_input: { requestId: string; optionId: string }) => true);
  const sendPrompt = vi.fn(async (_input: { traceId: string }) => {});
  const project = {
    id: "fixture",
    hostId: "local",
    name: "fixture",
    roots: [{ rootPath: root, position: 0, isPrimary: true }],
    deleted: false,
    position: 0,
  };
  const service = createBotsService({
    repo,
    runStartupBackgroundTasks: false,
    credentialService: {
      load: async () => "fixture",
      inspectStore: vi.fn(),
      recoverStore: vi.fn(),
      save: vi.fn(),
      delete: vi.fn(),
    },
    projectService: {
      readProjects: async () => [project],
      readTree: async () => ({ projects: [project], tasks: [] }),
      prepareSession: async () => ({
        workspacePath: root,
        projectId: project.id,
        additionalDirectories: [],
      }),
    } as never,
    modelSelectionService: {
      getView: vi.fn(async () => ({
        effectiveSelection: { providerId: "demo", modelId: "model" },
        providers: [],
      })) as never,
    },
    zcodeTaskService: {
      respondPermission: respond,
      sendPrompt,
      resumeTask: vi.fn(),
      getTaskSnapshot: async () => null,
      getTaskModelSelection: async () => ({ providerId: "demo", modelId: "model" }),
      listDeletedTaskIds: async () => [],
      getTaskConfigOptions: async () => [],
      onDynamicTaskEvent: () => (listener: typeof receive) => {
        receive = listener;
        return { dispose() {} };
      },
    } as unknown as IZCodeTaskService,
  });
  const submit = (update: unknown) =>
    service.handleProviderCallbackResponse("telegram", { botId: bot.id, update });
  const chat = { id: 7, type: "private" };
  let seq = 0;
  const manual = (text: string) =>
    submit({ message: { from: { id: 7 }, chat, message_id: ++seq, text } });
  const click = (data: string, id = "click-" + ++seq, user = 7) =>
    submit({
      callback_query: { id, data, from: { id: user }, message: { chat, message_id: 3 } },
    });
  const state = async () => (await repo.readState()).bots[bot.id]!;
  let traceId: string;
  const emit = (event: Record<string, unknown>) =>
    receive({ taskId, traceId, inputId: traceId, ...event } as ZCodeStreamEvent);
  return {
    respond,
    submit,
    manual,
    click,
    state,
    cards,
    repo,
    emit,
    failNext(method: string) {
      fail = method;
    },
    async begin() {
      const result = await manual("开始");
      expect(result.ok, result.replies[0]?.text).toBe(true);
      await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
      traceId = sendPrompt.mock.calls[0][0].traceId;
      await emit({ type: "task_run_started", startedAt: 1, inputOrigin: "desktop" });
    },
    async ask(requestId: string) {
      const before = cards.length;
      await emit({
        type: "permission_request",
        requestId,
        kind: "read",
        description: "fixture",
        raw: {},
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow", response: { decision: "allow" } },
          { optionId: "deny", kind: "reject_once", name: "Deny", response: { decision: "deny" } },
        ],
      });
      expect(cards).toHaveLength(before + 1);
      return cards.at(-1)!;
    },
    async close() {
      await service.disposeAllAndWait();
      setDataBaseDir(null);
      await rm(root, { recursive: true, force: true });
    },
  };
}

// OW-P104：原消息编号可以被多次点击共用，不能替代一次点击的回调编号。
it("没有有效回调编号时不产生入站消息，普通文本仍使用消息编号", () => {
  const query = callback.update.callback_query;
  for (const id of [undefined, null, "", " \t ", 42]) {
    const update = { callback_query: { ...query, id } };
    expect(provider.parseCallback({ botId: bot.id, update })).toEqual([]);
    expect(provider.parseCallback({ botId: bot.id, ...update })).toEqual([]);
  }
  expect(provider.parseCallback(callback)[0]?.actor.providerMessageId).toBe(query.id);
  const message = { ...query.message, from: query.from, text: "/help" };
  expect(provider.parseCallback({ botId: bot.id, message })).toMatchObject([
    { text: "/help", actor: { providerMessageId: "3" } },
  ]);
});

it("有效审批按钮缺少 callback_query.id 时不提交，下一次合法点击仍能通过", async () => {
  const h = await approvalFixture();
  try {
    await h.begin();
    const [data] = await h.ask("pending");
    const { from, message } = callback.update.callback_query;
    await h.submit({ callback_query: { data, from, message } });
    expect(h.respond).not.toHaveBeenCalled();
    expect((await h.state()).pendingPermissionOptions?.[0].handledAt).toBeUndefined();
    await h.click(data, "valid-click");
    expect(h.respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: "pending", optionId: "allow" }),
    );
  } finally {
    await h.close();
  }
});

it.each(["editMessageReplyMarkup", "sendMessage"])(
  "审批 A 的 %s 失败后，旧按钮或重投不能提交 B",
  async (method) => {
    const h = await approvalFixture();
    try {
      await h.begin();
      const a = "A-" + "请求".repeat(100);
      const b = "B-" + "请求".repeat(100);
      const [old] = await h.ask(a);
      h.failNext(method);
      const first = h.click(old, "original");
      if (method === "sendMessage") await expect(first).rejects.toThrow();
      else expect((await first).ok).toBe(true);
      expect((await h.state()).pendingPermissionOptions?.[0].handledAt).toBeTruthy();
      await h.click(old);
      const [current, reject] = await h.ask(b);
      await h.click(old, "original");
      const stale = await h.click(old);
      expect(h.respond.mock.calls.map(([p]) => p.requestId)).toEqual([a]);
      expect(stale.replies[0]?.text).toContain("OpenZWork");
      expect((await h.state()).pendingPermissionOptions?.[0].handledAt).toBeUndefined();
      expect(h.cards).toHaveLength(2);
      expect(current).not.toBe(old);
      expect(h.cards.flat().every((data) => Buffer.byteLength(data) <= 64)).toBe(true);
      await h.click(reject);
      await h.click(current);
      expect(h.respond.mock.calls.map(([p]) => [p.requestId, p.optionId])).toEqual([
        [a, "allow"],
        [b, "deny"],
      ]);
    } finally {
      await h.close();
    }
  },
);

it("无归属旧按钮和其他用户不能提交，原请求仍可由本人在业务失败后重试", async () => {
  const h = await approvalFixture();
  try {
    await h.begin();
    const [button] = await h.ask("current");
    for (const data of [
      "zc:permission:1",
      "zc:permission:1junk",
      button + ":bad",
      "zc:cmd:/permission 1",
    ]) {
      const stale = await h.click(data);
      expect(stale.replies[0]?.text).toContain("OpenZWork");
    }
    await h.click(button, "other", 8);
    expect(h.respond).not.toHaveBeenCalled();
    h.respond.mockRejectedValueOnce(new Error("synthetic failure"));
    expect((await h.click(button, "retry")).ok).toBe(false);
    expect((await h.state()).pendingPermissionOptions?.[0].handledAt).toBeUndefined();
    expect((await h.click(button, "retry")).ok).toBe(true);
    expect(h.respond.mock.calls.map(([p]) => p.requestId)).toEqual(["current", "current"]);
    expect((await h.state()).pendingPermissionOptions?.[0].handledAt).toBeTruthy();
    await h.emit({
      type: "permission_request",
      requestId: "current",
      kind: "read",
      description: "重复事件",
      raw: {},
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow", response: { decision: "allow" } },
      ],
    });
    expect(h.cards).toHaveLength(1);
  } finally {
    await h.close();
  }
});

it("相同请求编号跨任务或绑定后失效，手动 /permission 仍可处理当前选项", async () => {
  const h = await approvalFixture();
  try {
    await h.begin();
    const [button] = await h.ask("shared");
    const state = await h.state();
    for (const change of [{ activeTaskId: "next-task" }, { privateBindingId: "next-binding" }]) {
      await h.repo.writeState({ version: 3, bots: { [bot.id]: { ...state, ...change } } });
      await h.click(button);
      expect(h.respond).not.toHaveBeenCalled();
    }
    await h.manual("/permission 1");
    expect(h.respond).toHaveBeenCalledTimes(1);
    expect(h.respond.mock.calls[0][0].requestId).toBe("shared");
  } finally {
    await h.close();
  }
});

it.each(["/approve first allow", "/deny first", "permission_response"])(
  "收到 %s 后原按钮不能再次提交",
  async (mode) => {
    const h = await approvalFixture();
    try {
      await h.begin();
      const [button] = await h.ask("first");
      if (mode === "permission_response") {
        await h.emit({
          type: "permission_response",
          requestId: "first",
          optionId: "allow",
          response: { decision: "allow" },
        });
      } else {
        await h.manual(mode);
        expect(h.respond).toHaveBeenCalledTimes(1);
      }
      await h.click(button);
      expect(h.respond).toHaveBeenCalledTimes(mode === "permission_response" ? 0 : 1);
    } finally {
      await h.close();
    }
  },
);

it("A 的业务确认晚于 B 的到达时，A 的旧按钮不能重放，B 的有效批准不能丢失", async () => {
  const h = await approvalFixture();
  try {
    await h.begin();
    const [a] = await h.ask("A");
    h.respond.mockImplementationOnce(async () => {
      await h.ask("B");
      return true;
    });
    await h.click(a);
    await h.click(a);
    await h.click(h.cards[1][0]);
    expect(h.respond.mock.calls.map(([p]) => p.requestId)).toEqual(["A", "B"]);
  } finally {
    await h.close();
  }
});

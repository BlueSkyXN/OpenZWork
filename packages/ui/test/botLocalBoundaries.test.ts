// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BotConfig, BotProvider, BotWorkspaceRef } from "@zcode/shared";
import { BotsDialog } from "@/BotsDialog.js";

const { bots, service, intl, platform } = vi.hoisted(() => {
  const bots: BotConfig[] = [];
  const service = {
    getConfig: vi.fn(async () => ({ version: 3, bots: [...bots] })),
    getStatus: async () => ({
      botRuntime: bots.map((bot) => ({
        botId: bot.id,
        provider: bot.provider,
        status: bot.enabled ? "idle" : "disabled",
      })),
    }),
    listWorkspaceRefs: vi.fn(async (): Promise<BotWorkspaceRef[]> => []),
    getStorageIssues: vi.fn(async () => [{ kind: "state", filename: "bot-state.v3.json" }]),
    recoverStorage: vi.fn(async () => {}),
    getBotStates: async () => [],
    saveBot: vi.fn(async ({ bot }: { bot: BotConfig }) => {
      bots.splice(0, bots.length, bot);
      return bot;
    }),
    createBindCode: vi.fn(async () => ({ code: "TESTBIND", expiresAt: Date.now() + 30_000 })),
    beginFeishuRegistration: vi.fn(async () => {
      throw new Error("模拟扫码服务离线");
    }),
    beginWeixinRegistration: vi.fn(async () => {
      throw new Error("模拟扫码服务离线");
    }),
  };
  return { bots, service, intl: { formatMessage: ({ id }: { id: string }) => id }, platform: {} };
});

vi.mock("@/hooks/useServices.js", () => ({ useServices: () => ({ botsService: service }) }));
vi.mock("@/hooks/usePlatform.js", () => ({ usePlatform: () => platform }));
vi.mock("@/i18n/IntlProvider.js", () => ({ useZCodeIntl: () => ({ intl }) }));
vi.mock("@/hooks/useConfirmDialog.js", () => ({ useConfirmDialog: () => async () => true }));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("@/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/BotsDialog/BoundGroupsCard.js", () => ({ BoundGroupsCard: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  bots.length = 0;
  service.listWorkspaceRefs.mockReset();
  vi.clearAllMocks();
});

function openBot(provider: BotProvider) {
  return render(
    createElement(BotsDialog, {
      open: true,
      embedded: true,
      entryProvider: provider,
      onOpenChange: vi.fn(),
    }),
  );
}

function configuredBot(provider: BotProvider, enabled = false): BotConfig {
  return {
    id: "test-bot",
    name: "Test bot",
    provider,
    enabled,
    credentialRef: "test-ref",
    currentOptions: {},
    allowedCommands: {
      status: true,
      new: true,
      workspace: true,
      model: true,
      thoughtLevel: true,
      reply: true,
    },
    allowedWorkspaces: ["*"],
    replyMode: "assistant_changes",
  };
}

it.each(["feishu", "lark", "weixin"] as const)(
  "%s 新建后保持停用，点击扫码才请求注册",
  async (provider) => {
    const view = openBot(provider);
    // 高负载 CI 上首次渲染可能超过默认的 1 秒，只放宽扫码按钮出现的等待时间。
    const scan = await view.findByRole("button", { name: "bots.scanQrCode" }, { timeout: 5000 });
    expect(service.saveBot).toHaveBeenCalledWith(expect.objectContaining({ previous: null }));
    expect(bots[0]?.enabled).toBe(false);
    expect(service.beginFeishuRegistration).not.toHaveBeenCalled();
    expect(service.beginWeixinRegistration).not.toHaveBeenCalled();
    fireEvent.click(scan);
    await waitFor(() =>
      expect(
        provider === "weixin" ? service.beginWeixinRegistration : service.beginFeishuRegistration,
      ).toHaveBeenCalledOnce(),
    );
  },
);

it.each(["feishu", "lark", "telegram", "weixin"] as const)(
  "%s 随启用状态展示聊天操作",
  async (provider) => {
    bots.push(configuredBot(provider));
    const view = openBot(provider);
    const toggle = await view.findByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(view.container.textContent).toContain("bots.enableToConnect");
    expect(service.createBindCode).not.toHaveBeenCalled();
    expect(view.queryByText("bots.connected")).toBeNull();
    expect(view.queryByText("bots.weixinActivationHint")).toBeNull();
    expect(view.queryByText("bots.bind")).toBeNull();

    fireEvent.click(toggle);
    const action = provider === "weixin" ? "bots.weixinActivationHint" : "/bind TESTBIND";
    await view.findByText(action);
    expect(service.createBindCode).toHaveBeenCalledTimes(provider === "weixin" ? 0 : 1);
    fireEvent.click(toggle);
    await view.findByText("bots.enableToConnect");
    expect(view.queryByText(action)).toBeNull();
    expect(view.queryByText("bots.connected")).toBeNull();
  },
);

// OW-P113：真实设置卡使用既有运行状态刷新，激活不以创建会话为前提。
it("微信激活投影在没有会话时收起提示，不增加状态请求", async () => {
  const bot = configuredBot("weixin", true);
  bots.push(bot);
  const current = await service.getStatus();
  let activated = false;
  const status = vi.spyOn(service, "getStatus").mockImplementation(async () => ({
    botRuntime: current.botRuntime.map((item) => ({ ...item, weixinActivated: activated })),
  }));
  const states = vi.spyOn(service, "getBotStates");
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  const view = openBot("weixin");
  await view.findByText("bots.weixinActivationHint");
  const poll = timeouts.mock.calls.find(([, ms]) => ms === 2000)?.[0];
  if (typeof poll !== "function") throw new Error("missing status poll");
  const prior = status.mock.calls.length;
  activated = true;
  await act(async () => {
    poll();
  });
  expect(status).toHaveBeenCalledTimes(prior + 1);
  expect(view.queryByText("bots.weixinActivationHint")).toBeNull();
  expect(view.getByText("bots.connected")).toBeTruthy();
  expect(states).toHaveBeenCalledOnce();
  expect(service.saveBot).not.toHaveBeenCalled();
});

it.each([true, false])("微信激活投影为 %s 时不被旧会话、过期刷新覆盖", async (active) => {
  const bot = configuredBot("weixin", true);
  bots.push(bot);
  const current = await service.getStatus();
  const projection = (value: boolean) => ({
    botRuntime: current.botRuntime.map((item) => ({ ...item, weixinActivated: value })),
  });
  const stale = Promise.withResolvers<ReturnType<typeof projection>>();
  vi.spyOn(service, "getStatus")
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue(projection(active));
  vi.spyOn(service, "getBotStates").mockResolvedValue(
    active ? [] : [{ botId: bot.id, weixinActivatedAt: 1 } as never],
  );
  const view = openBot("weixin");
  await view.findByText("bots.connected");
  const hint = () => Boolean(view.queryByText("bots.weixinActivationHint"));
  expect(hint()).toBe(!active);
  await act(async () => {
    stale.resolve(projection(!active));
    await stale.promise;
  });
  expect(hint()).toBe(!active);
});

it("微信激活投影在同一机器人更换账号后忽略旧配置与状态回执", async () => {
  bots.push({ ...configuredBot("weixin", true), providerUserId: "first" });
  const read = service.getStatus.bind(service);
  const status = vi.spyOn(service, "getStatus").mockImplementation(async () => {
    const current = await read();
    return {
      botRuntime: current.botRuntime.map((item) => ({
        ...item,
        weixinActivated: bots[0]?.providerUserId === "first",
      })),
    };
  });
  const view = openBot("weixin");
  const toggle = await view.findByRole("switch");
  expect(view.queryByText("bots.weixinActivationHint")).toBeNull();
  const stale = Promise.withResolvers<Awaited<ReturnType<typeof service.getStatus>>>();
  const old = await status();
  status.mockReturnValueOnce(stale.promise);
  fireEvent.click(toggle);
  await view.findByText("bots.enableToConnect");
  service.saveBot.mockImplementationOnce(async ({ bot }) => {
    const next = { ...bot, providerUserId: "second", credentialRef: "second-ref" };
    bots.splice(0, bots.length, next);
    return next;
  });
  fireEvent.click(toggle);
  await view.findByText("bots.weixinActivationHint");
  await act(async () => {
    stale.resolve(old);
    await stale.promise;
  });
  expect(view.getByText("bots.weixinActivationHint")).toBeTruthy();
  expect(view.queryByText("bots.enableToConnect")).toBeNull();
});

it("微信激活投影缺省时兼容旧 Host 的会话激活时间", async () => {
  const bot = configuredBot("weixin", true);
  bots.push(bot);
  vi.spyOn(service, "getBotStates").mockResolvedValue([
    { botId: bot.id, weixinActivatedAt: 1 } as never,
  ]);
  const view = openBot("weixin");
  await view.findByText("bots.connected");
  expect(view.queryByText("bots.weixinActivationHint")).toBeNull();
});

it("飞书绑定码在停用后返回时，关闭的面板不显示旧码或开始轮询", async () => {
  bots.push(configuredBot("feishu", true));
  const pending = Promise.withResolvers<{ code: string; expiresAt: number }>();
  service.createBindCode.mockReturnValueOnce(pending.promise);
  const view = openBot("feishu");
  const toggle = await view.findByRole("switch");
  await waitFor(() => expect(service.createBindCode).toHaveBeenCalledOnce());
  fireEvent.click(toggle);
  await view.findByText("bots.enableToConnect");
  const readsWhileDisabled = service.getConfig.mock.calls.length;
  await act(async () => {
    pending.resolve({ code: "LATECODE", expiresAt: Date.now() + 30_000 });
    await pending.promise;
  });
  expect(view.queryByText("/bind LATECODE")).toBeNull();
  expect(service.getConfig).toHaveBeenCalledTimes(readsWhileDisabled);
  fireEvent.click(toggle);
  await view.findByText("/bind TESTBIND");
  expect(service.createBindCode).toHaveBeenCalledTimes(2);
});

it.each(["feishu", "telegram"] as const)(
  "%s 重新启用后的绑定码不会被上一次启用的迟到回包覆盖",
  async (provider) => {
    bots.push(configuredBot(provider, true));
    const previous = Promise.withResolvers<{ code: string; expiresAt: number }>();
    service.createBindCode.mockReturnValueOnce(previous.promise);
    const view = openBot(provider);
    const toggle = await view.findByRole("switch");
    await waitFor(() => expect(service.createBindCode).toHaveBeenCalledOnce());
    fireEvent.click(toggle);
    await view.findByText("bots.enableToConnect");
    // 模拟停用期间修改了工作区范围，重新启用的保存回执带回当前配置。
    service.saveBot.mockImplementationOnce(async ({ bot }) => {
      const saved = { ...bot, allowedWorkspaces: ["project-b"] };
      bots.splice(0, bots.length, saved);
      return saved;
    });
    fireEvent.click(toggle);
    await view.findByText("/bind TESTBIND");
    expect(service.createBindCode).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ allowedWorkspaces: ["project-b"] }),
    );
    await act(async () => {
      previous.resolve({ code: "OBSOLETE", expiresAt: Date.now() + 30_000 });
      await previous.promise;
    });
    expect(view.queryByText("/bind OBSOLETE")).toBeNull();
    expect(view.getByText("/bind TESTBIND")).toBeTruthy();
    expect(service.createBindCode).toHaveBeenCalledTimes(2);
  },
);

// OW-P076：通过真实权限卡和对话框的保存回调验证，取消最后一项绝不能提交通配符。
it("指定项目至少保留一个，先勾选另一项后才可取消原项", async () => {
  bots.push({ ...configuredBot("feishu"), allowedWorkspaces: ["a"] });
  service.listWorkspaceRefs.mockResolvedValue(
    ["a", "b"].map((id) => ({ id, label: id, workspacePath: "/" + id })),
  );
  const view = openBot("feishu");
  const first = await view.findByTitle("a");
  expect(first.hasAttribute("disabled")).toBe(true);
  fireEvent.click(first);
  expect(service.saveBot).not.toHaveBeenCalled();
  fireEvent.click(view.getByTitle("b"));
  await waitFor(() => expect(view.getByTitle("a").hasAttribute("disabled")).toBe(false));
  expect(service.saveBot).toHaveBeenLastCalledWith(
    expect.objectContaining({
      previous: expect.objectContaining({ allowedWorkspaces: ["a"] }),
    }),
  );
  expect(bots[0]?.allowedWorkspaces).toEqual(["a", "b"]);
  fireEvent.click(view.getByTitle("a"));
  await waitFor(() => expect(view.getByTitle("a").hasAttribute("disabled")).toBe(false));
  expect(bots[0]?.allowedWorkspaces).toEqual(["b"]);
  expect(view.getByTitle("b").hasAttribute("disabled")).toBe(true);
});

it("机器人存储损坏和恢复期间阻止新建，恢复后允许继续", async () => {
  service.getConfig.mockRejectedValueOnce(new Error("broken"));
  const pending = Promise.withResolvers<void>();
  service.recoverStorage.mockReturnValueOnce(pending.promise);
  const view = openBot("feishu");
  const recover = await view.findByTestId("bot-storage-recover");
  const buttons = view.getAllByRole("button", { name: "bots.addBot" });
  const add = buttons[0]!;
  expect(buttons.every((button) => button.hasAttribute("disabled"))).toBe(true);
  fireEvent.click(recover);
  await waitFor(() => expect(service.recoverStorage).toHaveBeenCalledOnce());
  expect(add.hasAttribute("disabled")).toBe(true);
  expect(service.saveBot).not.toHaveBeenCalled();
  await act(async () => pending.resolve());
  await waitFor(() => expect(add.hasAttribute("disabled")).toBe(false));
  await waitFor(() => expect(service.saveBot).toHaveBeenCalledOnce());
});

it("旧配置空列表仍按全部项目展示，不自动写回", async () => {
  bots.push({ ...configuredBot("feishu"), allowedWorkspaces: [] });
  const view = openBot("feishu");
  const trigger = await view.findByTestId("bots-project-access-trigger");
  expect(trigger.textContent).toContain("bots.allowedWorkspaces.mode.all");
  expect(service.saveBot).not.toHaveBeenCalled();
});

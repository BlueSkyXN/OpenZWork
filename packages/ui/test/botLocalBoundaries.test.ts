// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BotConfig, BotProvider, BotWorkspaceRef } from "@zcode/shared";
import { BotsDialog } from "@/BotsDialog.js";

const { bots, service, intl, platform } = vi.hoisted(() => {
  const bots: BotConfig[] = [];
  const service = {
    cancelBindCodeRequest: vi.fn(async (_id: string) => {}),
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

// OW-P112、OW-P113：桌面可查询绑定码时，微信仍只需既有状态刷新，不额外轮询绑定配置。
it.each([false, true])("微信无会话时按运行状态收起激活提示，支持绑定观察：%s", async (watch) => {
  const bot = configuredBot("weixin", true);
  bots.push(bot);
  const current = await service.getStatus();
  let activated = false;
  const status = vi.spyOn(service, "getStatus").mockImplementation(async () => ({
    ...(watch ? { bindingWatch: true as const } : {}),
    botRuntime: current.botRuntime.map((item) => ({ ...item, weixinActivated: activated })),
  }));
  const states = vi.spyOn(service, "getBotStates");
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  const view = openBot("weixin");
  await view.findByText("bots.weixinActivationHint");
  const poll = timeouts.mock.calls.find(([, ms]) => ms === 2000)?.[0];
  if (typeof poll !== "function") throw new Error("missing status poll");
  const prior = status.mock.calls.length;
  const reads = service.getConfig.mock.calls.length;
  activated = true;
  await act(async () => {
    poll();
  });
  expect(status).toHaveBeenCalledTimes(prior + 1);
  expect(service.getConfig).toHaveBeenCalledTimes(reads);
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

// OW-P112：初次申请和到期续签都走同一服务，离开页面时取消自己的在途申请。
it("接收窗口尚未就绪时提示并允许手动重试，关闭面板中止申请", async () => {
  bots.push(configuredBot("telegram", true));
  const pending = Promise.withResolvers<{ code: string; expiresAt: number }>();
  service.createBindCode
    .mockRejectedValueOnce(new Error("bot-binding-unavailable"))
    .mockReturnValueOnce(pending.promise);
  const view = openBot("telegram");
  await view.findByText("bots.runtime.connectionBlocksBinding");
  fireEvent.click(view.getByText("bots.bind"));
  await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(2));
  const args = service.createBindCode.mock.calls.at(-1) as unknown as [{ requestId: string }];
  view.unmount();
  expect(service.cancelBindCodeRequest).toHaveBeenCalledExactlyOnceWith(args[0].requestId);
  await act(async () => {
    pending.reject(new Error("aborted"));
    await pending.promise.catch(() => {});
  });
});

it("等待接收窗口时，另一窗口停用机器人会停止重试", async () => {
  bots.push(configuredBot("telegram", true));
  service.createBindCode.mockRejectedValueOnce(new Error("bot-binding-unavailable"));
  const view = openBot("telegram");
  await view.findByText("bots.runtime.connectionBlocksBinding");
  bots[0] = configuredBot("telegram", false);
  await waitFor(() => expect(view.queryByText("bots.runtime.connectionBlocksBinding")).toBeNull(), {
    timeout: 3500,
  });
  expect(view.getByText("bots.enableToConnect")).toBeTruthy();
  expect(service.createBindCode).toHaveBeenCalledOnce();
});

function desktopBindingStatus(error = false) {
  const original = service.getStatus;
  const invalid = new Set<string>();
  const status = vi.spyOn(service, "getStatus").mockImplementation(async (requestId?: string) => {
    const result = await original();
    return {
      ...result,
      botRuntime: result.botRuntime.map((item) => (error ? { ...item, status: "error" } : item)),
      bindingWatch: true,
      bindingCurrent: requestId ? !invalid.has(requestId) : undefined,
    };
  });
  return { invalid, restore: () => status.mockRestore() };
}

it.each(["等待", "已显示"])(
  "OW-P112：%s期间其他窗口停用再启用，继续申请且保留改名草稿",
  async (phase) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    bots.push(configuredBot("telegram", true));
    const desktop = desktopBindingStatus();
    try {
      if (phase === "等待")
        service.createBindCode.mockRejectedValueOnce(new Error("bot-binding-unavailable"));
      const view = openBot("telegram");
      await view.findByText(
        phase === "等待" ? "bots.runtime.connectionBlocksBinding" : "bots.bindCommand",
      );
      fireEvent.click(view.getByRole("button", { name: "Test bot" }));
      const draft = view.getByDisplayValue("Test bot") as HTMLInputElement;
      fireEvent.change(draft, { target: { value: "local draft " } });
      bots[0] = configuredBot("telegram", false);
      await view.findByText("bots.enableToConnect", {}, { timeout: 3500 });
      bots[0] = { ...configuredBot("telegram", true), name: "updated" };
      await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(2), {
        timeout: 3500,
      });
      await view.findByText("bots.bindCommand");
      expect(draft.isConnected && draft.value === "local draft ").toBe(true);
      expect(service.saveBot).not.toHaveBeenCalled();
    } finally {
      desktop.restore();
      vi.unstubAllGlobals();
    }
  },
  10000,
);

it("OW-P112：迟到的配置读取不覆盖正在保存的工作区选择，保存后再申请", async () => {
  const desktop = desktopBindingStatus();
  const prior = { ...configuredBot("telegram", true), allowedWorkspaces: ["a"] };
  bots.push(prior);
  service.listWorkspaceRefs.mockResolvedValue(
    ["a", "b"].map((id) => ({ id, label: id, workspacePath: "/" + id })),
  );
  const save = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  try {
    const view = openBot("telegram");
    await view.findByText("bots.bindCommand");
    service.getConfig.mockImplementationOnce(async () => {
      started.resolve();
      await read.promise;
      return { version: 3, bots: [prior] };
    });
    await started.promise;
    service.saveBot.mockImplementationOnce(async ({ bot }) => {
      await save.promise;
      bots.splice(0, bots.length, bot);
      return bot;
    });
    fireEvent.click(view.getByTitle("b"));
    await act(async () => read.resolve());
    expect(view.getByTitle("b").getAttribute("aria-pressed")).toBe("true");
    expect(service.createBindCode).toHaveBeenCalledOnce();
    await act(async () => save.resolve());
    await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(2));
    expect(service.createBindCode).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedWorkspaces: ["a", "b"] }),
    );
  } finally {
    await act(async () => {
      save.resolve();
      read.resolve();
    });
    desktop.restore();
  }
});

it("OW-P112：Telegram 工作区保存迟到，保留微信选择和草稿且不重新申请", async () => {
  const telegram = {
    ...configuredBot("telegram", true),
    id: "first",
    name: "First",
    allowedWorkspaces: ["a"],
  };
  const weixin = {
    ...configuredBot("weixin", true),
    id: "other",
    name: "Other",
    providerUserId: "synthetic",
  };
  bots.push(weixin, telegram);
  const desktop = desktopBindingStatus();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  service.listWorkspaceRefs.mockResolvedValue(
    ["a", "b"].map((id) => ({ id, label: id, workspacePath: "/" + id })),
  );
  const save = Promise.withResolvers<void>();
  service.saveBot.mockImplementationOnce(async ({ bot }) => {
    await save.promise;
    bots[bots.findIndex((item) => item.id === bot.id)] = bot;
    return bot;
  });
  try {
    const view = openBot("weixin");
    await view.findByText("bots.weixinActivationHint");
    fireEvent.click(view.getByText("First"));
    await view.findByText("bots.bindCommand");
    fireEvent.click(view.getByTitle("b"));
    await waitFor(() => expect(service.saveBot).toHaveBeenCalledOnce());
    fireEvent.click(view.getByText("Other"));
    await view.findByText("bots.weixinActivationHint");
    fireEvent.click(view.getByRole("button", { name: "Other" }));
    const draft = view.getByDisplayValue("Other") as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "local draft " } });
    const prior = service.createBindCode.mock.calls.length;
    await act(async () => save.resolve());
    expect(bots.find((bot) => bot.id === telegram.id)?.allowedWorkspaces).toEqual(["a", "b"]);
    expect.soft(Boolean(view.queryByText("bots.weixinActivationHint"))).toBe(true);
    expect.soft(draft.isConnected && draft.value === "local draft ").toBe(true);
    expect.soft(Boolean(view.queryByText("bots.bindCommand"))).toBe(false);
    expect.soft(service.createBindCode.mock.calls.length - prior).toBe(0);
    fireEvent.keyDown(draft, { key: "Escape" });
    fireEvent.click(view.getByText("First"));
    await view.findByText("bots.bindCommand");
    expect(view.getByTitle("b").getAttribute("aria-pressed")).toBe("true");
    expect(service.createBindCode).toHaveBeenCalledTimes(prior + 1);
    expect(service.createBindCode).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedWorkspaces: ["a", "b"] }),
    );
  } finally {
    save.resolve();
    desktop.restore();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["扩展", true],
  ["扩展", false],
  ["收窄", true],
  ["收窄", false],
] as const)(
  "OW-P112：%s工作区切走再切回，保存成功=%s，结果前不签发",
  async (direction, success) => {
    const old = direction === "扩展" ? ["a"] : ["a", "b"];
    const draft = direction === "扩展" ? ["a", "b"] : ["a"];
    const tg = {
      ...configuredBot("telegram", true),
      id: "tg",
      name: "First",
      allowedWorkspaces: old,
    };
    const wx = {
      ...configuredBot("weixin", true),
      id: "wx",
      name: "Other",
      providerUserId: "synthetic",
    };
    bots.push(wx, tg);
    const desktop = desktopBindingStatus();
    const save = Promise.withResolvers<void>();
    service.listWorkspaceRefs.mockResolvedValue(
      ["a", "b"].map((id) => ({ id, label: id, workspacePath: "/" + id })),
    );
    service.saveBot.mockImplementationOnce(async ({ bot }) => {
      await save.promise;
      if (!success) throw new Error("synthetic rejection");
      bots[1] = bot;
      return bot;
    });
    const scopes = () =>
      service.createBindCode.mock.calls.map(
        (call) => (call as unknown as [{ allowedWorkspaces: string[] }])[0].allowedWorkspaces,
      );
    try {
      const view = openBot("weixin");
      await view.findByText("bots.weixinActivationHint");
      fireEvent.click(view.getByText("First"));
      await view.findByText("bots.bindCommand");
      fireEvent.click(view.getByTitle("b"));
      expect(service.saveBot).toHaveBeenCalledOnce();
      fireEvent.click(view.getByText("Other"));
      await view.findByText("bots.weixinActivationHint");
      fireEvent.click(view.getByText("First"));
      await act(async () => {});
      const workspace = view.getByTitle("b");
      expect.soft(workspace.hasAttribute("disabled")).toBe(true);
      expect.soft(workspace.getAttribute("aria-pressed")).toBe(String(draft.includes("b")));
      expect.soft(scopes()).toEqual([old]);
      expect.soft(Boolean(view.queryByText("bots.bindCommand"))).toBe(false);
      await act(async () => save.resolve());
      await view.findByText("bots.bindCommand");
      expect(scopes()).toEqual([old, success ? draft : old]);
      expect(view.getByTitle("b").getAttribute("aria-pressed")).toBe(
        String((success ? draft : old).includes("b")),
      );
      expect(view.getByTitle("b").hasAttribute("disabled")).toBe(false);
    } finally {
      save.resolve();
      desktop.restore();
    }
  },
);

it("OW-P112：保存被拒后等待最新配置，按其他窗口真正保存的范围申请", async () => {
  const tg = { ...configuredBot("telegram", true), allowedWorkspaces: ["a", "b"] };
  bots.push(tg);
  const desktop = desktopBindingStatus();
  const reading = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  service.listWorkspaceRefs.mockResolvedValue(
    ["a", "b"].map((id) => ({ id, label: id, workspacePath: "/" + id })),
  );
  service.saveBot.mockImplementationOnce(async () => {
    bots[0] = { ...tg, allowedWorkspaces: ["b"] };
    service.getConfig.mockImplementationOnce(async () => {
      reading.resolve();
      await finish.promise;
      return { version: 3, bots: [...bots] };
    });
    throw new Error("synthetic concurrent edit");
  });
  try {
    const view = openBot("telegram");
    await view.findByText("bots.bindCommand");
    fireEvent.click(view.getByTitle("b"));
    await reading.promise;
    expect(service.createBindCode).toHaveBeenCalledOnce();
    expect(view.queryByText("bots.bindCommand")).toBeNull();
    await act(async () => finish.resolve());
    await view.findByText("bots.bindCommand");
    expect(service.createBindCode).toHaveBeenCalledTimes(2);
    expect(service.createBindCode).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedWorkspaces: ["b"] }),
    );
  } finally {
    finish.resolve();
    desktop.restore();
  }
});

it.each([true, false])(
  "OW-P112：保存成功=%s 时停留在另一个机器人，独立编辑和开关不受影响",
  async (success) => {
    const tg = {
      ...configuredBot("telegram", true),
      id: "tg",
      name: "First",
      allowedWorkspaces: ["a", "b"],
    };
    const wx = {
      ...configuredBot("weixin", true),
      id: "wx",
      name: "Other",
      providerUserId: "synthetic",
      allowedWorkspaces: ["a"],
    };
    bots.push(wx, tg);
    const desktop = desktopBindingStatus();
    const save = Promise.withResolvers<void>();
    service.listWorkspaceRefs.mockResolvedValue(
      ["a", "b"].map((id) => ({ id, label: id, workspacePath: "/" + id })),
    );
    service.getConfig.mockImplementation(async () => ({
      version: 3,
      bots: bots.map((item) => ({ ...item })),
    }));
    const persist = async ({ bot }: { bot: BotConfig }) => {
      bots[bots.findIndex((item) => item.id === bot.id)] = bot;
      return bot;
    };
    service.saveBot
      .mockImplementationOnce(async (params) => {
        await save.promise;
        if (!success) throw new Error("synthetic rejection");
        return persist(params);
      })
      .mockImplementationOnce(persist)
      .mockImplementationOnce(persist);
    try {
      const view = openBot("weixin");
      await view.findByText("bots.weixinActivationHint");
      fireEvent.click(view.getByText("First"));
      await view.findByText("bots.bindCommand");
      fireEvent.click(view.getByTitle("b"));
      fireEvent.click(view.getByText("Other"));
      await view.findByText("bots.weixinActivationHint");
      fireEvent.click(view.getByTitle("b"));
      await waitFor(() => expect(bots[0]?.allowedWorkspaces).toEqual(["a", "b"]));
      fireEvent.click(view.getByRole("switch"));
      await view.findByText("bots.enableToConnect");
      await act(async () => save.resolve());
      expect(Boolean(view.queryByText("bots.enableToConnect"))).toBe(true);
      expect(bots[0]?.enabled).toBe(false);
      expect(bots[0]?.allowedWorkspaces).toEqual(["a", "b"]);
      expect(bots[1]?.allowedWorkspaces).toEqual(success ? ["a"] : ["a", "b"]);
      expect(service.createBindCode).toHaveBeenCalledOnce();
    } finally {
      save.resolve();
      desktop.restore();
      service.getConfig.mockReset();
      service.saveBot.mockReset();
    }
  },
);

it("OW-P112：两次刷新间授权撤销又恢复，收起旧码，按当前范围重新申请", async () => {
  bots.push(configuredBot("telegram", true));
  const desktop = desktopBindingStatus();
  try {
    const view = openBot("telegram");
    await view.findByText("bots.bindCommand");
    const [{ requestId }] = service.createBindCode.mock.calls[0] as unknown as [
      { requestId: string },
    ];
    const next = Promise.withResolvers<{ code: string; expiresAt: number }>();
    service.createBindCode.mockReturnValueOnce(next.promise);
    desktop.invalid.add(requestId);
    await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(2), { timeout: 3500 });
    expect(view.queryByText("bots.bindCommand")).toBeNull();
    await act(async () =>
      next.resolve({ code: crypto.randomUUID(), expiresAt: Date.now() + 30000 }),
    );
    await view.findByText("bots.bindCommand");
  } finally {
    desktop.restore();
    service.createBindCode.mockReset();
  }
});

it.each(["feishu", "telegram"] as const)(
  "OW-P112：%s 当前窗口报错时可手动重试，成功后展示接收窗口签发结果",
  async (provider) => {
    bots.push(configuredBot(provider, true));
    const desktop = desktopBindingStatus(true);
    try {
      service.createBindCode.mockRejectedValueOnce(new Error("bot-binding-unavailable"));
      const view = openBot(provider);
      await view.findByText("bots.runtime.connectionBlocksBinding");
      fireEvent.click(view.getByText("bots.bind"));
      await view.findByText("bots.bindCommand");
      expect(service.createBindCode).toHaveBeenCalledTimes(2);
    } finally {
      desktop.restore();
    }
  },
);

it("OW-P112：本机残留连接报错期间自动恢复和到期续码仍可用", async () => {
  const desktop = desktopBindingStatus(true);
  bots.push(configuredBot("lark", true));
  service.createBindCode.mockRejectedValueOnce(new Error("bot-binding-unavailable"));
  try {
    const view = openBot("lark");
    await view.findByText("bots.runtime.connectionBlocksBinding");
    await view.findByText("bots.bindCommand", {}, { timeout: 7000 });
    expect(service.createBindCode).toHaveBeenCalledTimes(2);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
    try {
      await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(3));
      expect(view.queryByText("bots.bindCommand")).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  } finally {
    desktop.restore();
  }
}, 10000);

it("接收窗口就绪后自动重试并在到期时再次申请", async () => {
  bots.push(configuredBot("feishu", true));
  service.createBindCode.mockRejectedValueOnce(new Error("bot-binding-unavailable"));
  const view = openBot("feishu");
  await view.findByText("bots.runtime.connectionBlocksBinding");
  await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(2), { timeout: 6500 });
  expect(view.queryByText("bots.runtime.connectionBlocksBinding")).toBeNull();
  const now = Date.now();
  const date = vi.spyOn(Date, "now").mockReturnValue(now + 60000);
  try {
    await waitFor(() => expect(service.createBindCode).toHaveBeenCalledTimes(3));
  } finally {
    date.mockRestore();
  }
}, 10000);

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

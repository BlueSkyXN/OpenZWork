// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { EnterpriseSettings, availableUpdates } from "@/enterprise-openzwork/index.js";
import type { EnterpriseSyncState, IEnterpriseSyncService } from "@zcode/services";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  setCredential: vi.fn(),
  refreshProviders: vi.fn(),
  marketplace: vi.fn(),
  updateMarket: vi.fn(),
  installPlugin: vi.fn(),
  workspace: vi.fn(),
  readProviders: vi.fn(),
}));
vi.mock("@/hooks/usePlatform.js", () => ({
  usePlatform: () => ({ openExternal: mocks.openExternal }),
}));
vi.mock("@/hooks/useServices.js", () => ({
  useServices: () => ({
    providerSettingsService: {
      setEnterpriseProviderCredential: mocks.setCredential,
      refresh: mocks.refreshProviders,
    },
    pluginManagementService: {
      addPluginMarketplace: mocks.marketplace,
      updatePluginMarketplace: mocks.updateMarket,
      installPlugin: mocks.installPlugin,
    },
    fileService: { ensureConversationWorkspace: mocks.workspace },
  }),
}));
vi.mock("@/hooks/useProviderSettingsView.js", () => ({
  useProviderSettingsServiceView: mocks.readProviders,
}));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
afterEach(() => cleanup());

const initial: EnterpriseSyncState = {
  enabled: false,
  reportEnabled: false,
  hasToken: false,
  categoryErrors: {},
  osPlatform: "darwin",
  osArch: "arm64",
  appVersion: "4.2.0+openzwork.9",
};
const connected: EnterpriseSyncState = {
  ...initial,
  enabled: true,
  url: "https://example.org/manifest",
  current: {
    id: "a",
    name: "Example Enterprise",
    connectionId: "first-connection",
    generation: "demo-generation",
    revision: "2",
    resources: {},
    syncInterval: 900,
    canReport: true,
    canContribute: true,
    installedSkills: [],
    enabledAgentIds: [],
    enabledCommandIds: [],
    enabledMcpIds: [],
  },
};

it("只在明确连接时启动，刷新错误不清空目录，退出需要确认", async () => {
  const service = {
    getState: vi.fn().mockResolvedValue(initial),
    connect: vi.fn().mockResolvedValue(connected),
    sync: vi.fn().mockRejectedValue(new Error("enterprise.network")),
    disconnect: vi.fn().mockResolvedValue(initial),
    setReporting: vi.fn(),
    install: vi.fn(),
    contribute: vi.fn(),
    setMcpEnabled: vi.fn(),
    setTextResourceEnabled: vi.fn(),
  } satisfies IEnterpriseSyncService;
  render(createElement(EnterpriseSettings, { service }));
  const url = await screen.findByTestId("enterprise-url");
  expect(service.connect).not.toHaveBeenCalled();
  fireEvent.change(url, { target: { value: connected.url } });
  fireEvent.click(screen.getByTestId("enterprise-connect"));
  await screen.findByText("Example Enterprise");
  expect(service.connect).toHaveBeenCalledWith({ url: connected.url, reportEnabled: false });
  fireEvent.click(screen.getByTestId("enterprise-sync"));
  await screen.findByRole("alert");
  expect(screen.getByText("Example Enterprise")).toBeDefined();
  fireEvent.click(screen.getByTestId("enterprise-disconnect"));
  expect(service.disconnect).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByTestId("enterprise-confirm-disconnect"));
  await waitFor(() => expect(service.disconnect).toHaveBeenCalledWith("first-connection"));
  await screen.findByTestId("enterprise-url");
});

it("只选择同一渠道和本机架构的更高版本，按数字比较 OpenZWork 修订号", () => {
  const update = {
    id: "mac",
    product: "desktop",
    version: "4.2.0+openzwork.10",
    platform: "darwin",
    arch: "arm64",
    downloadUrl: "https://example.org/m.dmg",
  } as const;
  const resources = {
    updates: {
      revision: "1",
      items: [
        update,
        { ...update, id: "older", version: "4.2.0+openzwork.8" },
        { ...update, id: "arch", arch: "x64" as const },
        { ...update, id: "beta", channel: "beta" },
        { ...update, id: "unknown", version: "nightly" },
        { ...update, id: "cli", product: "cli", version: "999.0.0" },
        { ...update, id: "server", product: "server", version: "1.0.0" },
      ],
    },
  };
  expect(availableUpdates(initial, resources).map((item) => item.id)).toEqual(["mac"]);
  expect(
    availableUpdates(initial, {
      ...resources,
      settings: { revision: "1", items: [{ id: "updates.channel", value: "beta" }] },
    }).map((item) => item.id),
  ).toEqual(["beta"]);
  expect(
    availableUpdates(initial, {
      ...resources,
      settings: { revision: "1", items: [{ id: "updates.channel", value: false }] },
    }).map((item) => item.id),
  ).toEqual(["mac"]);
  expect(availableUpdates({ ...initial, appVersion: update.version }, resources)).toEqual([]);
});

type Directory = NonNullable<EnterpriseSyncState["current"]>["resources"];
function show(resources: Directory = {}) {
  const state = { ...connected, current: { ...connected.current!, resources } };
  const service = {
    getState: vi.fn().mockResolvedValue(state),
    connect: vi.fn(),
    sync: vi.fn().mockResolvedValue(state),
    disconnect: vi.fn().mockResolvedValue(initial),
    setReporting: vi.fn().mockResolvedValue({ ...state, reportEnabled: true }),
    install: vi
      .fn()
      .mockResolvedValue({ ...state, current: { ...state.current, installedSkills: ["demo"] } }),
    contribute: vi.fn().mockResolvedValue({ accepted: true }),
    setMcpEnabled: vi
      .fn()
      .mockResolvedValue({ ...state, current: { ...state.current, enabledMcpIds: ["web"] } }),
    setTextResourceEnabled: vi.fn(),
  } satisfies IEnterpriseSyncService;
  const { rerender } = render(createElement(EnterpriseSettings, { service }));
  return {
    service,
    state,
    rerender: () => rerender(createElement(EnterpriseSettings, { service })),
  };
}

it("桌面更新与其他产品分组，只打开所选下载链接，保留清单中的产品顺序", async () => {
  mocks.openExternal.mockClear();
  const entry = (product: string, version: string) => ({
    id: product,
    product,
    version,
    platform: "darwin" as const,
    arch: "arm64" as const,
    channel: "beta",
    downloadUrl: "https://example.org/" + product,
  });
  const cli = entry("cli", "1.0.0");
  const server = entry("server", "99.0.0");
  const desktop = entry("desktop", "4.2.0+openzwork.10");
  const { service, state } = show({
    settings: { revision: "1", items: [{ id: "updates.channel", value: "beta" }] },
    updates: {
      revision: "1",
      items: [
        cli,
        desktop,
        server,
        entry("tools", "preview"),
        { ...cli, id: "wrongPlatform", platform: "win32" },
        { ...server, id: "wrongArch", arch: "x64" },
        { ...cli, id: "wrongChannel", channel: "stable" },
      ],
    },
  });
  fireEvent.click(await screen.findByText("enterprise.kind.updates"));
  const summary = screen.getByText("enterprise.kind.updates").closest("details")!;
  expect(summary.textContent).toMatch(
    /desktopUpdates.*openzwork\.10.*otherDownloads.*1\.0\.0.*99\.0\.0.*tools.*preview/,
  );
  expect(screen.queryByText("enterprise.noUpdates")).toBeNull();
  expect(mocks.openExternal).not.toHaveBeenCalled();
  const buttons = screen.getAllByText("enterprise.download");
  expect(buttons).toHaveLength(4);
  fireEvent.click(buttons[2]!);
  expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(server.downloadUrl);
  expect(service.install).not.toHaveBeenCalled();

  const sync = (updates: Directory["updates"]) => {
    service.sync.mockResolvedValue({
      ...state,
      current: { ...state.current, resources: { ...state.current.resources, updates } },
    });
    fireEvent.click(screen.getByTestId("enterprise-sync"));
  };
  sync({ revision: "2", items: [cli] });
  await screen.findByText("enterprise.noUpdates");
  expect(screen.getByText("enterprise.otherDownloads")).toBeTruthy();
  expect(screen.getAllByText("enterprise.download")).toHaveLength(1);
  sync({ revision: "3", items: [desktop] });
  await waitFor(() => expect(screen.queryByText("enterprise.otherDownloads")).toBeNull());
  expect(screen.getByText("enterprise.desktopUpdates")).toBeTruthy();
  sync({ revision: "4", items: [] });
  await waitFor(() => expect(screen.queryByText("enterprise.kind.updates")).toBeNull());
});

it("仅对已接入的设置显示推荐值和渠道，保留其他键的原值与最低版本", async () => {
  show({
    features: {
      revision: "1",
      items: [
        { id: "dynamicWorkflow", enabled: false, minClientVersion: "4.2.0" },
        { id: "legacy.feature", enabled: true },
      ],
    },
    settings: {
      revision: "1",
      items: [
        { id: "updates.channel", value: "beta" },
        { id: "legacy.zero", value: 0 },
      ],
    },
  });
  expect(await screen.findByText("enterprise.workflow")).toBeTruthy();
  for (const label of [
    "enterprise.defaultOff",
    "enterprise.requiresVersion",
    "enterprise.updateChannel",
    "beta",
    "legacy.feature",
    "true",
    "legacy.zero",
    "0",
  ]) {
    expect(screen.getByText(label)).toBeTruthy();
  }
  expect(screen.getAllByText("enterprise.viewOnly")).toHaveLength(2);
  expect(screen.queryByText("enterprise.defaultOn")).toBeNull();
});

it("错误类型的更新渠道仅供查看", async () => {
  show({
    settings: { revision: "1", items: [{ id: "updates.channel", value: false }] },
  });
  expect(await screen.findByText("enterprise.viewOnly")).toBeTruthy();
  expect(screen.getByText("updates.channel")).toBeTruthy();
  expect(screen.getByText("false")).toBeTruthy();
  expect(screen.queryByText("enterprise.updateChannel")).toBeNull();
});

it("回报开关只作用于看到的连接，技能用当前代次安装，MCP 需确认目标", async () => {
  const { service } = show({
    skills: {
      revision: "1",
      items: [
        { id: "demo", name: "Demo", version: "1", downloadUrl: "./a.zip", sha256: "a".repeat(64) },
      ],
    },
    mcp: {
      revision: "1",
      items: [
        { id: "web", name: "Docs", type: "http", url: "https://example.org/mcp" },
        { id: "cli", name: "Manual", type: "stdio", command: "example" },
      ],
    },
  });
  const reports = await screen.findByRole("switch");
  fireEvent.click(reports);
  await waitFor(() => expect(reports.getAttribute("aria-checked")).toBe("true"));
  expect(service.setReporting).toHaveBeenCalledWith(true, "first-connection");
  fireEvent.click(screen.getByText("enterprise.install"));
  await waitFor(() => expect(screen.queryByText("enterprise.install")).toBeNull());
  expect(service.install).toHaveBeenCalledWith("skills", "demo", "demo-generation");
  expect(screen.getByText("enterprise.manual")).toBeDefined();
  fireEvent.click(screen.getByText("enterprise.enable"));
  await screen.findByText("enterprise.disable");
  expect(service.setMcpEnabled).toHaveBeenCalledWith("web", true, {
    type: "http",
    url: "https://example.org/mcp",
    source: connected.url,
    connectionId: "first-connection",
  });
});

it.each(["agents", "commands"] as const)("采用 %s 时提交所见连接和正文", async (kind) => {
  const item = { id: "review", name: "Review", description: "Demo", content: "Read" };
  const { service } = show({ [kind]: { revision: "1", items: [item] } });
  fireEvent.click(await screen.findByText("Review"));
  fireEvent.click(screen.getByText("enterprise.enable"));
  expect(service.setTextResourceEnabled).toHaveBeenCalledWith(kind, item.id, true, {
    ...item,
    source: connected.url,
    connectionId: "first-connection",
  });
});

it("投稿只发明确填写的内容，失败后保留文本，成功时关闭", async () => {
  const { service } = show();
  service.contribute.mockRejectedValueOnce(new Error("enterprise.network"));
  fireEvent.click(await screen.findByText("enterprise.contribute"));
  const submit = await screen.findByText("enterprise.submit");
  fireEvent.change(screen.getByLabelText("enterprise.name"), { target: { value: "Demo" } });
  const body = screen.getByLabelText("enterprise.body") as HTMLTextAreaElement;
  fireEvent.change(body, { target: { value: "Demo body" } });
  expect(service.contribute).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await screen.findByText("enterprise.submitError");
  expect(body.value).toBe("Demo body");
  expect(service.contribute).toHaveBeenCalledWith(
    { schemaVersion: 1, category: "skills", name: "Demo", content: "Demo body" },
    "demo-generation",
  );
  fireEvent.click(submit);
  await screen.findByText("enterprise.submitted");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("切换同址的连接时清除密钥草稿，再绑定新连接的模型引用写入", async () => {
  const api = { type: "openai-responses", baseUrl: "https://models.example.org/v1" } as const;
  const commit = vi.fn();
  mocks.readProviders.mockReturnValue({
    state: {
      status: "ready",
      view: {
        revision: "r2",
        providers: [
          {
            providerId: "enterprise:managed",
            enterprise: { id: "managed", credentialWritable: true },
            effectiveConfig: { api },
          },
        ],
      },
    },
    commit,
  });
  const { service, state } = show({
    providers: {
      revision: "2",
      items: [{ id: "managed", name: "Provider", api, models: [{ id: "a", name: "Model" }] }],
    },
  });
  fireEvent.click(await screen.findByText("enterprise.addKey"));
  fireEvent.change(screen.getByLabelText("enterprise.modelKey"), {
    target: { value: "synthetic-draft" },
  });
  service.getState.mockResolvedValue({
    ...state,
    current: { ...state.current, connectionId: "other" },
  });
  fireEvent.focus(window);
  await screen.findByText("enterprise.addKey");
  expect(mocks.setCredential).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("enterprise.addKey"));
  const field = screen.getByLabelText("enterprise.modelKey") as HTMLInputElement;
  expect(field.value).toBe("");
  fireEvent.change(field, { target: { value: "synthetic-input" } });
  fireEvent.click(screen.getByText("enterprise.save"));
  await screen.findByText("enterprise.saved");
  expect(mocks.setCredential).toHaveBeenCalledWith("enterprise:managed", "synthetic-input", "r2");
  expect(commit).toHaveBeenCalledOnce();
});

it("凭据库不可读时关闭编辑并丢弃旧输入，重读恢复后只能重新填写", async () => {
  mocks.setCredential.mockReset();
  mocks.refreshProviders.mockReset();
  const api = { type: "openai-responses", baseUrl: "https://models.example.org/v1" } as const;
  const provider = { id: "managed", name: "Provider", api, models: [{ id: "a", name: "Model" }] };
  const view = (revision: number, credentialWritable: boolean) => ({
    revision,
    providers: [
      {
        providerId: "enterprise:a:managed",
        enterprise: { id: provider.id, credentialConfigured: revision === 1, credentialWritable },
        effectiveConfig: { api },
      },
    ],
  });
  const commit = vi.fn();
  const publish = (revision: number, writable: boolean) =>
    mocks.readProviders.mockReturnValue({
      state: { status: "ready", view: view(revision, writable) },
      commit,
    });
  publish(1, true);
  const { rerender } = show({
    providers: {
      revision: "1",
      items: [provider, { ...provider, id: "public", name: "Public", credentialMode: "none" }],
    },
  });
  fireEvent.click(await screen.findByText("enterprise.editKey"));
  fireEvent.change(screen.getByLabelText("enterprise.modelKey"), {
    target: { value: "fixture-old" },
  });
  publish(2, false);
  rerender();
  expect(screen.queryByLabelText("enterprise.modelKey")).toBeNull();
  for (const action of ["save", "removeKey", "editKey", "addKey", "error.stale"]) {
    expect(screen.queryByText("enterprise." + action)).toBeNull();
  }
  expect(screen.getByText("enterprise.error.credentials")).toBeDefined();
  expect(screen.getByText("enterprise.noKey")).toBeDefined();
  mocks.refreshProviders.mockResolvedValueOnce(view(3, true));
  fireEvent.click(screen.getByText("enterprise.reloadProvider"));
  await waitFor(() => expect(commit).toHaveBeenCalledWith(view(3, true)));
  expect(mocks.refreshProviders).toHaveBeenCalledExactlyOnceWith("enterprise-credential");
  publish(3, true);
  rerender();
  expect(screen.queryByText("enterprise.error.credentials")).toBeNull();
  fireEvent.click(screen.getByText("enterprise.addKey"));
  const field = screen.getByLabelText("enterprise.modelKey") as HTMLInputElement;
  expect(field.value).toBe("");
  expect(mocks.setCredential).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "fixture-new" } });
  mocks.setCredential.mockResolvedValueOnce(view(4, true));
  fireEvent.click(screen.getByText("enterprise.save"));
  await screen.findByText("enterprise.saved");
  expect(mocks.setCredential).toHaveBeenCalledExactlyOnceWith(
    "enterprise:a:managed",
    "fixture-new",
    3,
  );
});

it.each([
  ["save", true],
  ["removeKey", true],
  ["save", false],
  ["removeKey", false],
] as const)("另一窗口替换凭据后旧表单不能 %s，已收到通知：%s", async (action, notified) => {
  mocks.setCredential.mockReset();
  const api = { type: "openai-responses", baseUrl: "https://models.example.org/v1" } as const;
  const providerId = "enterprise:a:managed";
  const providers = [
    {
      providerId,
      enterprise: { id: "managed", credentialConfigured: true, credentialWritable: true },
      effectiveConfig: { api },
    },
  ];
  const commit = vi.fn();
  const view = (revision: number) => ({ revision, providers });
  const publish = (revision: number) =>
    mocks.readProviders.mockReturnValue({
      state: { status: "ready", view: view(revision) },
      commit,
    });
  publish(1);
  const { rerender } = show({
    providers: {
      revision: "1",
      items: [{ id: "managed", name: "Provider", api, models: [{ id: "a", name: "Model" }] }],
    },
  });
  fireEvent.click(await screen.findByText("enterprise.editKey"));
  fireEvent.change(screen.getByLabelText("enterprise.modelKey"), {
    target: { value: "fixture-old" },
  });
  if (notified) {
    publish(2);
    rerender();
  } else {
    mocks.setCredential.mockRejectedValueOnce(
      Object.assign(new Error("企业模型设置已变化，请刷新后重试"), { code: "enterprise.stale" }),
    );
  }
  fireEvent.click(screen.getByText("enterprise." + action));
  await screen.findByText("enterprise.error.stale");
  if (notified) expect(mocks.setCredential).not.toHaveBeenCalled();
  else
    expect(mocks.setCredential).toHaveBeenCalledWith(
      providerId,
      action === "save" ? "fixture-old" : null,
      1,
    );
  expect(screen.queryByLabelText("enterprise.modelKey")).toBeNull();
  mocks.refreshProviders.mockResolvedValueOnce(view(2));
  fireEvent.click(screen.getByText("enterprise.reloadProvider"));
  await waitFor(() => expect(commit).toHaveBeenCalledWith(view(2)));
  publish(2);
  rerender();
  fireEvent.click(await screen.findByText("enterprise.editKey"));
  const field = screen.getByLabelText("enterprise.modelKey") as HTMLInputElement;
  expect(field.value).toBe("");
  fireEvent.change(field, { target: { value: "fixture-new" } });
  mocks.setCredential.mockResolvedValueOnce(view(3));
  fireEvent.click(screen.getByText("enterprise.save"));
  await screen.findByText("enterprise.saved");
  expect(mocks.setCredential).toHaveBeenLastCalledWith(providerId, "fixture-new", 2);
  expect(mocks.setCredential).toHaveBeenCalledTimes(notified ? 1 : 2);
});

it("插件只在确认后使用实际市场标识，指定版本未匹配时不报告安装成功", async () => {
  mocks.workspace.mockResolvedValue({ path: "/synthetic" });
  mocks.marketplace.mockResolvedValue({ marketplace: { id: "resolved-market" } });
  mocks.installPlugin.mockResolvedValue({
    installedPlugins: [{ id: "review@resolved-market", version: "1.0.0" }],
  });
  show({
    plugins: {
      revision: "1",
      items: [{ id: "review", name: "review", marketplaceId: "alias", version: "2.0.0" }],
    },
    marketplaces: {
      revision: "1",
      items: [{ id: "alias", name: "Company", source: "https://example.org/plugins" }],
    },
  });
  fireEvent.click(await screen.findByText("enterprise.install"));
  expect(mocks.marketplace).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("enterprise.confirm"));
  await screen.findByText("enterprise.error.invalid");
  expect(mocks.installPlugin).toHaveBeenCalledWith({
    workspacePath: "/synthetic",
    marketplace: "resolved-market",
    pluginName: "review",
    scope: "user",
    expectedVersion: "2.0.0",
  });
  expect(screen.queryByText("enterprise.pluginAdded")).toBeNull();
});

it("窗口重新激活时重试，恢复后清除读错误", async () => {
  const { service } = show();
  await screen.findByText("Example Enterprise");
  service.getState.mockRejectedValueOnce(new Error("unreadable"));
  fireEvent.focus(window);
  await screen.findByText("enterprise.error.storage");
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("中文投稿按整个 JSON 的 UTF-8 字节限制拦截，可修改后继续", async () => {
  const { service } = show();
  fireEvent.click(await screen.findByText("enterprise.contribute"));
  fireEvent.change(screen.getByLabelText("enterprise.name"), { target: { value: "Draft" } });
  const body = screen.getByLabelText("enterprise.body");
  fireEvent.change(body, { target: { value: "字".repeat(310000) } });
  const submit = screen.getByText("enterprise.submit") as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(screen.getByText("enterprise.submitSize")).toBeDefined();
  expect(service.contribute).not.toHaveBeenCalled();
  fireEvent.change(body, { target: { value: "缩短后的内容" } });
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  await screen.findByText("enterprise.submitted");
  expect(service.contribute).toHaveBeenCalledOnce();
});

it("多个企业提供方只读取一份模型设置视图", async () => {
  mocks.readProviders.mockClear().mockReturnValue({ state: { status: "loading" } });
  show({
    providers: {
      revision: "1",
      items: ["a", "b", "c"].map((id) => ({
        id,
        name: "Provider-" + id,
        api: { type: "openai-responses" as const, baseUrl: "https://example.org/" + id },
        models: [{ id: "model", name: "Model" }],
      })),
    },
  });
  await screen.findByText("Provider-c");
  expect(mocks.readProviders).toHaveBeenCalledOnce();
});

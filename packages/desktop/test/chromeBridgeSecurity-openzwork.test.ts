import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { ChromeExtensionBrowserBackend } from "../src/main/browserView/chromeExtension/chromeExtensionBrowserBackend.js";
import { ChromeExtensionTabView } from "../src/main/browserView/chromeExtension/chromeExtensionTabView.js";
import type { ChromeExtensionConnection } from "../src/main/browserView/chromeExtension/chromeExtensionConnection.js";

const tabId = "chrome-tab:7";
const blocked = [
  "file:///example.txt",
  "data:text/plain,example",
  "blob:https://example.test/id",
  "ftp://example.test",
  "chrome://settings",
  "about:blank#fragment",
  "https://chromewebstore.google.com/",
  "",
];
const allowed = ["about:blank", "http://example.test/", "https://example.test/"];

function desktop() {
  const current = { url: allowed[0], tabId: 7 };
  const request = vi.fn(async (method: string, params: { method?: string }) => {
    if (method === "tabs.list") return [current];
    if (method === "tabs.get") return current;
    if (params.method === "Page.getNavigationHistory") return { entries: [current] };
    return {};
  });
  const backend = new ChromeExtensionBrowserBackend({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
  backend.attachConnection({
    hello: { instanceId: "fixture1" },
    request,
    onEvent: () => () => {},
    onClose: () => () => {},
  } as unknown as ChromeExtensionConnection);
  const context = {
    browserId: "extension:fixture1",
    browserGeneration: 1,
    workspaceKey: "work",
    sessionId: "task",
    requestId: "request",
  };
  return {
    current,
    request,
    execute: (command: Parameters<typeof backend.execute>[1]) => backend.execute(context, command),
  };
}

async function worker() {
  const source = await readFile(
    new URL("../resources/chrome-extension/service-worker.js", import.meta.url),
    "utf8",
  );
  const current = { url: allowed[0], pendingUrl: "", id: 7 };
  const event = { addListener: vi.fn() };
  const onUpdated = { addListener: vi.fn() };
  const onConnect = { addListener: vi.fn() };
  const debug = {
    onEvent: event,
    onDetach: event,
    getTargets: async () => [],
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({})),
  };
  const chrome = {
    alarms: { onAlarm: event, create: vi.fn() },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    debugger: debug,
    tabs: { get: async () => current, query: async () => [current], onRemoved: event, onUpdated },
    runtime: { onConnect, onMessage: event, onStartup: event, onInstalled: event },
  };
  const api = runInNewContext(
    source + "\n;({dispatch, handleMessage, workerReady, onLinkClosed, linkFor})",
    {
      chrome,
      URL,
      AbortController,
      WebSocket: { OPEN: 1 },
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      fetch: async () => ({ ok: false }),
      setTimeout: vi.fn(),
      clearTimeout: vi.fn(),
    },
  );
  await api.workerReady;
  const call = (method: string, params = {}) =>
    api.dispatch(1, method, { tabId: 7, ...params }, () => {});
  return { current, debug, call, api, onConnect, update: onUpdated.addListener.mock.calls[0][0] };
}

it("OZ-C001 · 弹窗订阅当前连接，缺失名称不冒充官方客户端，断开只移除所属实例", async () => {
  const { api, onConnect } = await worker();
  // 初始探测失败会回到 idle，等四个端口本轮探测结束后再模拟 welcome。
  await vi.waitFor(() => {
    for (const port of [47821, 47822, 47823, 47824]) expect(api.linkFor(port).state).toBe("idle");
  });
  const postMessage = vi.fn();
  const remove = vi.fn();
  onConnect.addListener.mock.calls[0][0]({
    name: "zcode-bridge-status",
    postMessage,
    onDisconnect: { addListener: remove },
  });
  const opened = () =>
    postMessage.mock.lastCall?.[0].links.filter((link: { state: string }) => link.state === "open");
  expect(opened()).toEqual([]);
  const connect = async (port: number, appName?: string) => {
    const socket = { readyState: 1, close: vi.fn() };
    const link = api.linkFor(port);
    Object.assign(link, { state: "awaitingWelcome", socket });
    await api.handleMessage(
      link,
      socket,
      JSON.stringify({ type: "welcome", app: "zcode", protocolVersion: 1, appName }),
    );
    return link;
  };
  const one = await connect(47821, "OpenZWork");
  await connect(47822, "ZCode");
  await connect(47823, "   ");
  expect(opened().map((link: { appName?: string }) => link.appName)).toEqual([
    "OpenZWork",
    "ZCode",
    undefined,
  ]);
  await api.onLinkClosed(one);
  expect(opened().map((link: { port: number }) => link.port)).toEqual([47822, 47823]);
  remove.mock.calls[0][0]();
  postMessage.mockClear();
  await connect(47821, "OpenZWork Preview");
  expect(postMessage).not.toHaveBeenCalled();
});

it("OZ-C001 · 首次安装与旧版目录同步使用同一扩展身份", async () => {
  const temp = await mkdtemp(join(tmpdir(), "bridge-brand-"));
  const resourcesPath = resolve(import.meta.dirname, "../resources");
  const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  vi.doMock("electron", () => ({ app: { isPackaged: true } }));
  vi.doMock("@zcode/services/node", () => ({ getAppConfigDir: () => temp }));
  try {
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    const { syncChromeExtensionDirectory, resolveChromeExtensionInstallDirectory } =
      await import("../src/main/browserView/chromeExtension/chromeExtensionIpc.js");
    const target = join(temp, "browser-extension");
    expect(resolveChromeExtensionInstallDirectory()).toBe(target);
    const manifest = join(target, "manifest.json");
    const bundled = JSON.parse(
      await readFile(join(resourcesPath, "chrome-extension/manifest.json"), "utf8"),
    );
    await syncChromeExtensionDirectory({ onlyIfInstalled: true });
    await expect(readFile(manifest, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await syncChromeExtensionDirectory()).toBe(target);
    expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual(bundled);
    const old = { ...bundled, version: "0.1.5" };
    expect(bundled.version).not.toBe(old.version);
    await writeFile(manifest, JSON.stringify(old));
    await writeFile(join(target, "popup.js"), "// previous version");
    await syncChromeExtensionDirectory({ onlyIfInstalled: true });
    const current = JSON.parse(await readFile(manifest, "utf8"));
    expect(current.version).toBe(bundled.version);
    expect(Boolean(current.key) && current.key === old.key).toBe(true);
    expect(await readFile(join(target, "popup.js"), "utf8")).toContain("zcode-bridge-status");
  } finally {
    if (original) Object.defineProperty(process, "resourcesPath", original);
    else Reflect.deleteProperty(process, "resourcesPath");
    vi.doUnmock("electron");
    vi.doUnmock("@zcode/services/node");
    await rm(temp, { recursive: true, force: true });
  }
});

describe("OW-P077 Chrome 扩展访问边界", () => {
  it("Main 在认领前拒绝受限地址，允许普通网页和精确空白页", async () => {
    const { current, execute, request } = desktop();
    for (const url of blocked) {
      current.url = url;
      expect(await execute({ method: "listUserTabs" })).toMatchObject({ userTabs: [] });
      expect(await execute({ method: "claimTab", tabId })).toMatchObject({
        ok: false,
        error: { code: "navigation_blocked" },
      });
    }
    expect(request.mock.calls.some(([method]) => method === "debugger.attach")).toBe(false);
    for (const url of allowed) {
      current.url = url;
      expect(await execute({ method: "claimTab", tabId })).toMatchObject({ ok: true });
    }
  });

  it("已认领页面跳转后重新检查，停止页面指令并允许交还用户", async () => {
    const { current, execute, request } = desktop();
    expect(await execute({ method: "claimTab", tabId })).toMatchObject({ ok: true });
    request.mockClear();
    current.url = blocked[0];
    for (const method of ["claimTab", "getState", "browserViewportReset"] as const) {
      expect(await execute({ method, tabId })).toMatchObject({
        ok: false,
        error: { code: "navigation_blocked" },
      });
    }
    expect(request.mock.calls.some(([method]) => method === "debugger.send")).toBe(false);
    expect(await execute({ method: "close", tabId })).toMatchObject({ ok: true });
  });

  it("随包扩展独立验证当前页、待导航地址、导航目标和跳转事件", async () => {
    const { current, debug, call, update } = await worker();
    for (const url of blocked) {
      current.url = url;
      await expect(call("debugger.attach")).rejects.toMatchObject({ code: "restricted_url" });
    }
    expect(debug.attach).not.toHaveBeenCalled();
    current.url = allowed[1];
    current.pendingUrl = blocked[0];
    await expect(call("debugger.attach")).rejects.toMatchObject({ code: "restricted_url" });
    current.pendingUrl = "";
    await call("debugger.attach");
    await expect(
      call("debugger.send", { method: "Page.navigate", params: { url: blocked[1] } }),
    ).rejects.toMatchObject({ code: "restricted_url" });
    expect(debug.sendCommand).not.toHaveBeenCalled();
    await call("debugger.send", { method: "Page.getLayoutMetrics" });
    expect(debug.sendCommand).toHaveBeenCalledTimes(1);
    current.url = blocked[0];
    update(7, { url: current.url }, current);
    expect(debug.detach).toHaveBeenCalledOnce();
    await expect(call("debugger.send", { method: "Page.getLayoutMetrics" })).rejects.toBeDefined();
    expect(debug.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("受限页面保留清理所需的 ID，正在执行的指令不返回跨页面的结果", async () => {
    const { current, debug, call, update } = await worker();
    current.url = "";
    current.pendingUrl = "about:blank";
    await call("debugger.attach");
    debug.sendCommand.mockImplementationOnce(async () => {
      current.pendingUrl = "";
      current.url = blocked[0];
      update(7, { url: current.url }, current);
      return {};
    });
    await expect(call("debugger.send", { method: "Page.getLayoutMetrics" })).rejects.toBeDefined();
    expect(await call("tabs.list")).toMatchObject([{ tabId: 7, url: "", title: "" }]);
  });

  it("历史导航不得进入受限页面", async () => {
    const { call, debug } = await worker();
    await call("debugger.attach");
    debug.sendCommand.mockResolvedValueOnce({ entries: [{ id: 1, url: blocked[0] }] });
    await expect(
      call("debugger.send", { method: "Page.navigateToHistoryEntry", params: { entryId: 1 } }),
    ).rejects.toMatchObject({ code: "restricted_url" });
    expect(debug.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("兼容 v1 握手，重复 welcome 被拒，旧连接上的迟到附加立刻解除", async () => {
    const { api, debug } = await worker();
    const socket = { close: vi.fn(), readyState: 1, send: vi.fn() };
    const link = { port: 1, state: "awaitingWelcome", socket };
    const welcome = JSON.stringify({ type: "welcome", app: "zcode", protocolVersion: 1 });
    await api.handleMessage(link, socket, welcome);
    expect(link.state).toBe("open");
    const request = JSON.stringify({
      type: "request",
      id: 1,
      method: "debugger.attach",
      params: { tabId: 7 },
    });
    debug.attach.mockImplementationOnce(async () => {
      await api.onLinkClosed(link);
    });
    await api.handleMessage(link, socket, request);
    expect(debug.attach).toHaveBeenCalledOnce();
    expect(debug.detach).toHaveBeenCalledOnce();
    expect(socket.send).not.toHaveBeenCalled();
    await api.handleMessage({ ...link, state: "open", socket }, socket, welcome);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("握手完成前和旧连接上的请求都不分发", async () => {
    const { api, debug } = await worker();
    const socket = { close: vi.fn(), readyState: 1 };
    const link = { port: 1, state: "connecting", socket };
    const request = JSON.stringify({
      type: "request",
      id: 1,
      method: "debugger.attach",
      params: { tabId: 7 },
    });
    await api.handleMessage(link, socket, request);
    await api.handleMessage({ ...link, state: "open", socket: {} }, socket, request);
    expect(debug.attach).not.toHaveBeenCalled();
  });
});

it.each(["detach", "enable"])("OW-P077 附加中交还页面或初始化失败后允许重试 %s", async (mode) => {
  const gate = Promise.withResolvers<void>();
  const events: string[] = [];
  let first = true;
  const view = new ChromeExtensionTabView(
    {
      onEvent: () => () => {},
      async request(method: string, args: { method?: string }) {
        events.push(args.method ?? method);
        if (method === "debugger.attach") await gate.promise;
        if (first && args.method === "Page.enable" && mode === "enable") throw new Error("failed");
      },
    } as unknown as ChromeExtensionConnection,
    7,
  );
  const attach = view.ensureAttached();
  const leave = mode === "detach" ? view.detach() : undefined;
  gate.resolve();
  await Promise.allSettled([attach, leave]);
  expect(view.attached).toBe(false);
  expect(events).toContain("debugger.detach");
  first = false;
  await view.ensureAttached();
  expect(view.attached).toBe(true);
  expect(events.filter((v) => v === "debugger.attach")).toHaveLength(2);
  await view.detach();
  view.dispose();
});

it("OW-P077 同一标签页的旧排队请求不得通过新连接执行", async () => {
  const backend = new ChromeExtensionBrowserBackend({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let block = false;
  const connect = (gen: number) => {
    const request = vi.fn(async (method: string, args: { method?: string }) => {
      const current = { url: "https://example.test/", tabId: 7 };
      if (method === "tabs.get") return current;
      if (args.method === "Page.getNavigationHistory") {
        if (gen === 1 && block) {
          started.resolve();
          await gate.promise;
        }
        return { currentIndex: 0, entries: [current] };
      }
      return {};
    });
    backend.attachConnection({
      hello: { instanceId: "fixture1" },
      onEvent: () => () => {},
      onClose: () => () => {},
      request,
      close() {
        if (gen === 1) gate.reject(new Error("disconnected"));
      },
    } as unknown as ChromeExtensionConnection);
    return request;
  };
  const run = (requestId: string, method: "getState" | "claimTab" = "getState") =>
    backend.execute(
      {
        browserId: "extension:fixture1",
        browserGeneration: 1,
        workspaceKey: "work",
        sessionId: "task",
        requestId,
      },
      { method, tabId },
    );
  connect(1);
  expect((await run("claim", "claimTab")).ok).toBe(true);
  block = true;
  const first = run("first"),
    queued = run("second");
  await started.promise;
  const next = connect(2);
  await first;
  expect(await queued).toMatchObject({ ok: false, error: { code: "backend_unavailable" } });
  expect(next).not.toHaveBeenCalled();
  backend.close();
});

it("OW-P077 附加尚未完成时不能重复认领，重连后不保留未成功的归属", async () => {
  const backend = new ChromeExtensionBrowserBackend({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
  const page = { url: "https://example.test/", tabId: 7 };
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const connect = (generation: number) =>
    backend.attachConnection({
      hello: { instanceId: "fixture1" },
      onEvent: () => () => {},
      onClose: () => () => {},
      close: () => {},
      async request(method: string, args: { method?: string }) {
        if (method === "tabs.get") return page;
        if (method === "tabs.list") return [page];
        if (method === "debugger.attach" && generation === 1) {
          started.resolve();
          await finish.promise;
        }
        if (args.method === "Page.getNavigationHistory")
          return { currentIndex: 0, entries: [page] };
        return {};
      },
    } as unknown as ChromeExtensionConnection);
  const claim = (browserGeneration: number, requestId: string, sessionId: string) =>
    backend.execute(
      {
        browserId: "extension:fixture1",
        browserGeneration,
        requestId,
        sessionId,
        workspaceKey: "work",
      },
      { method: "claimTab", tabId },
    );
  connect(1);
  const first = claim(1, "first", "old");
  await started.promise;
  expect(backend.status()[0]?.controlledTabCount).toBe(0);
  expect((await claim(1, "repeat", "old")).ok).toBe(false);
  expect((await claim(1, "competing", "other")).ok).toBe(false);
  connect(2);
  finish.resolve();
  expect((await first).ok).toBe(false);
  expect(backend.status()[0]?.controlledTabCount).toBe(0);
  expect((await claim(2, "new", "other")).ok).toBe(true);
  backend.close();
});

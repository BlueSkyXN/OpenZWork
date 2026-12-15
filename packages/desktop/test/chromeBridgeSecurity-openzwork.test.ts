import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { ChromeExtensionBrowserBackend } from "../src/main/browserView/chromeExtension/chromeExtensionBrowserBackend.js";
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
    runtime: { onMessage: event, onStartup: event, onInstalled: event },
  };
  const api = runInNewContext(
    source + "\n;({dispatch, handleMessage, workerReady, onLinkClosed})",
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
  return { current, debug, call, api, update: onUpdated.addListener.mock.calls[0][0] };
}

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

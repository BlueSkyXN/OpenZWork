// ZCode Browser Bridge (Chrome MV3 service worker).
//
// It has only three jobs:
// 1. Connect to the local ZCode Desktop as a WebSocket client (Desktop main is the server and listens only on 127.0.0.1).
// 2. Manage the tabs ZCode opens: keep them in the "ZCode" group of a dedicated window; create, activate, close, and hand them back.
// 3. Relay chrome.debugger CDP commands and events to ZCode unchanged.
//
// Page semantics (snapshots, locators, clicks, screenshots) live in Desktop and share one CDP executor with the built-in browser.
// The extension keeps no business state such as session ownership: an MV3 service worker can be stopped at any time, so Desktop is the single source of truth.

const PROTOCOL_VERSION = 1;
const BRIDGE_PATH = "/zcode-browser-bridge/v1";
// Keep the same order as CHROME_EXTENSION_BRIDGE_PORTS in Desktop chromeExtensionProtocol.ts. Each ZCode
// instance (release, dev) takes one port, and the extension connects to every reachable instance.
const BRIDGE_PORTS = [47821, 47822, 47823, 47824];
const BRIDGE_APP_ID = "zcode";
const PROBE_TIMEOUT_MS = 1_000;
const PING_INTERVAL_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
const RECONNECT_JITTER_MS = 500;
const KEEPALIVE_ALARM = "zcode-bridge-keepalive";
// Chrome 120+ allows a minimum period of 30 seconds; this alarm restarts the connections after the service worker is stopped.
const KEEPALIVE_PERIOD_MINUTES = 0.5;
const CDP_PROTOCOL_VERSION = "1.3";
const GROUP_TITLE = "ZCode";
const GROUP_COLOR = "blue";
const WINDOW_WIDTH = 1280;
const WINDOW_HEIGHT = 900;
const INSTANCE_ID_KEY = "zcodeBridgeInstanceId";
const WINDOW_KEY_PREFIX = "zcodeWindow:";
const GROUP_KEY_PREFIX = "zcodeGroup:";

const ERROR_CODES = {
  tabNotFound: "tab_not_found",
  attachFailed: "attach_failed",
  notAttached: "not_attached",
  restrictedUrl: "restricted_url",
  badRequest: "bad_request",
};

// OW-P077: 与 Main 的 isAllowedExtensionUrl 保持一致。未识别的协议和缺失地址一律不附加。
function allowedUrl(raw) {
  if (raw === "about:blank") return true;
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.hostname !== "chromewebstore.google.com";
  } catch {
    return false;
  }
}

function allowedTab(tab) {
  return allowedUrl(tab.url || tab.pendingUrl) && (!tab.pendingUrl || allowedUrl(tab.pendingUrl));
}

function restrictedPage() {
  return new BridgeError(ERROR_CODES.restrictedUrl, "Chrome does not allow controlling this page");
}

async function checkedTab(tabId) {
  const tab = await getTab(tabId);
  if (!allowedTab(tab)) {
    stopRestrictedTab(tabId);
    throw restrictedPage();
  }
  return tab;
}

/** @type {Map<number, {port: number, socket?: WebSocket, state: "idle"|"probing"|"connecting"|"awaitingWelcome"|"open"|"closing", attempts: number, timer?: ReturnType<typeof setTimeout>, pingTimer?: ReturnType<typeof setInterval>, appName?: string}>} */
const links = new Map();
const statusPorts = new Set();
/** tabId -> the ZCode port that is debugging it. A tab belongs to one ZCode instance at a time. */
const debuggees = new Map();

class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function linkFor(port) {
  let link = links.get(port);
  if (!link) {
    link = { port, state: "idle", attempts: 0 };
    links.set(port, link);
  }
  return link;
}

async function instanceId() {
  const stored = await chrome.storage.local.get(INSTANCE_ID_KEY);
  const existing = stored[INSTANCE_ID_KEY];
  if (typeof existing === "string" && existing.length >= 8) return existing;
  const created = crypto.randomUUID();
  await chrome.storage.local.set({ [INSTANCE_ID_KEY]: created });
  return created;
}

function browserIdentity() {
  // Fix: the brands order changes between major versions (Chromium 147 lists "Chromium" first), so taking the first match
  // reported Chrome / Edge as "Chromium" and the settings page could not tell the browsers apart. Prefer the specific brand; use Chromium only when there is none.
  const brands = (navigator.userAgentData?.brands ?? []).filter((item) => !/Not/u.test(item.brand));
  const brand =
    brands.find((item) => item.brand !== "Chromium") ??
    brands.find((item) => item.brand === "Chromium");
  return {
    browserName: brand?.brand ?? "Chromium",
    browserVersion: brand?.version ?? "",
    platform: navigator.userAgentData?.platform ?? "",
  };
}

function send(link, message) {
  if (link.state !== "open" || !link.socket || link.socket.readyState !== WebSocket.OPEN) return;
  link.socket.send(JSON.stringify(message));
}

function scheduleReconnect(link) {
  if (link.timer) return;
  const delay =
    Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(link.attempts, 4)) +
    Math.floor(Math.random() * RECONNECT_JITTER_MS);
  link.attempts += 1;
  link.timer = setTimeout(() => {
    link.timer = undefined;
    void connect(link.port);
  }, delay);
}

/**
 * Probe with fetch before opening the WebSocket: a plain `new WebSocket` to a port with no listener leaves an
 * uncatchable ERR_CONNECTION_REFUSED on the extension error page, while a failed fetch can be handled quietly. credentials is "omit"
 * so large cookies set by other services on 127.0.0.1 are not sent.
 */
async function probe(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}${BRIDGE_PATH}/ping`, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const body = await response.json();
    if (body?.app !== BRIDGE_APP_ID || body?.protocolVersion !== PROTOCOL_VERSION) return undefined;
    return body;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function connect(port) {
  const link = linkFor(port);
  if (link.state !== "idle") return;
  link.state = "probing";
  publishStatus();
  const server = await probe(port);
  if (!server) {
    link.state = "idle";
    publishStatus();
    scheduleReconnect(link);
    return;
  }
  link.state = "connecting";
  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_PATH}`);
  } catch {
    link.state = "idle";
    publishStatus();
    scheduleReconnect(link);
    return;
  }
  link.socket = socket;
  socket.addEventListener("open", () => {
    void (async () => {
      const id = await instanceId();
      if (link.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      link.state = "awaitingWelcome";
      socket.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          extensionVersion: chrome.runtime.getManifest().version,
          instanceId: id,
          ...browserIdentity(),
        }),
      );
    })();
  });
  socket.addEventListener("message", (event) => {
    void handleMessage(link, socket, event.data);
  });
  socket.addEventListener("close", () => {
    if (link.socket !== socket) return;
    void onLinkClosed(link);
  });
}

async function onLinkClosed(link) {
  link.socket = undefined;
  // OW-P077: 旧调试器清理完成后才能在同一端口重连，避免旧清理任务解除新连接的调试器。
  link.state = "closing";
  link.appName = undefined;
  publishStatus();
  if (link.pingTimer) clearInterval(link.pingTimer);
  link.pingTimer = undefined;
  // After ZCode disconnects, its tabs must not keep the debugging bar; the tabs themselves stay with the user.
  const owned = [...debuggees.entries()].filter(([, port]) => port === link.port);
  for (const [tabId] of owned) {
    debuggees.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
  }
  link.state = "idle";
  void refreshBadge();
  scheduleReconnect(link);
}

async function handleMessage(link, socket, raw) {
  let message;
  try {
    message = JSON.parse(typeof raw === "string" ? raw : "");
  } catch {
    return;
  }
  if (link.socket !== socket || socket.readyState !== WebSocket.OPEN || !message || typeof message !== "object") return;
  if (message.type === "welcome") {
    if (link.state !== "awaitingWelcome" || message.app !== BRIDGE_APP_ID || message.protocolVersion !== PROTOCOL_VERSION) {
      socket.close();
      return;
    }
    link.state = "open";
    link.attempts = 0;
    link.appName = typeof message.appName === "string" ? message.appName.trim() || undefined : undefined;
    link.pingTimer = setInterval(() => send(link, { type: "ping" }), PING_INTERVAL_MS);
    void refreshBadge();
    return;
  }
  // OW-P077: 只有当前连接握手完成后才可执行命令，旧连接的异步结果不能交给新连接。
  if (link.state !== "open") {
    socket.close();
    return;
  }
  if (message.type === "ping") {
    send(link, { type: "pong" });
    return;
  }
  if (message.type !== "request" || typeof message.id !== "number") return;
  const requireCurrent = () => {
    if (link.socket !== socket || link.state !== "open" || socket.readyState !== WebSocket.OPEN) {
      throw new BridgeError(ERROR_CODES.notAttached, "Chrome bridge connection closed");
    }
  };
  try {
    const result = await dispatch(link.port, message.method, message.params ?? {}, requireCurrent);
    if (link.socket !== socket) return;
    send(link, { type: "response", id: message.id, result: result ?? {} });
  } catch (error) {
    if (link.socket !== socket) return;
    send(link, {
      type: "response",
      id: message.id,
      error: {
        code: error instanceof BridgeError ? error.code : undefined,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

function requireTabId(params) {
  const tabId = params?.tabId;
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new BridgeError(ERROR_CODES.badRequest, "tabId must be a non-negative integer");
  }
  return tabId;
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new BridgeError(ERROR_CODES.tabNotFound, `Chrome tab ${tabId} no longer exists`);
  }
}

async function groupTitleFor(groupId) {
  if (typeof groupId !== "number" || groupId < 0) return undefined;
  try {
    return (await chrome.tabGroups.get(groupId)).title;
  } catch {
    return undefined;
  }
}

async function tabInfo(tab) {
  // OW-P077: 受限页面仍存在，Main 需要按 ID 区分跳转与关闭，不能把标题和地址返回给调用者。
  if (!allowedTab(tab)) {
    return { tabId: tab.id, windowId: tab.windowId, url: "", title: "", active: tab.active === true };
  }
  const groupTitle = await groupTitleFor(tab.groupId);
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title ?? "",
    active: tab.active === true,
    ...(typeof tab.groupId === "number" && tab.groupId >= 0 ? { groupId: tab.groupId } : {}),
    ...(groupTitle ? { groupTitle } : {}),
    ...(tab.status ? { status: tab.status } : {}),
    ...(typeof tab.lastAccessed === "number" ? { lastAccessed: tab.lastAccessed } : {}),
    ...(typeof tab.width === "number" ? { width: tab.width } : {}),
    ...(typeof tab.height === "number" ? { height: tab.height } : {}),
  };
}

async function storedNumber(key) {
  const stored = await chrome.storage.session.get(key);
  return typeof stored[key] === "number" ? stored[key] : undefined;
}

/** The dedicated ZCode window: one per ZCode instance, so the active tab in the user's own windows does not change. */
async function existingZCodeWindow(port) {
  const windowId = await storedNumber(`${WINDOW_KEY_PREFIX}${port}`);
  if (windowId === undefined) return undefined;
  try {
    const win = await chrome.windows.get(windowId);
    return win.type === "normal" ? win.id : undefined;
  } catch {
    return undefined;
  }
}

async function addToZCodeGroup(port, tab) {
  const groupKey = `${GROUP_KEY_PREFIX}${port}`;
  const storedGroupId = await storedNumber(groupKey);
  if (storedGroupId !== undefined) {
    try {
      const group = await chrome.tabGroups.get(storedGroupId);
      if (group.windowId === tab.windowId) {
        await chrome.tabs.group({ tabIds: [tab.id], groupId: storedGroupId });
        return;
      }
    } catch {
      // The user removed the group; create it again below.
    }
  }
  const groupId = await chrome.tabs.group({
    tabIds: [tab.id],
    createProperties: { windowId: tab.windowId },
  });
  // Store groupId before setting the title: if the service worker stops before the title is set, the next instance can still claim the group.
  await chrome.storage.session.set({ [groupKey]: groupId });
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
}

async function createTab(port, requireCurrent) {
  const windowId = await existingZCodeWindow(port);
  requireCurrent();
  let tab;
  if (windowId === undefined) {
    // focused:false: do not take focus from the user's current window; Desktop calls tabs.reveal when the user needs to see it.
    const win = await chrome.windows.create({
      url: "about:blank",
      focused: false,
      type: "normal",
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT,
    });
    await chrome.storage.session.set({ [`${WINDOW_KEY_PREFIX}${port}`]: win.id });
    tab = win.tabs?.[0] ?? (await chrome.tabs.query({ windowId: win.id }))[0];
  } else {
    tab = await chrome.tabs.create({ windowId, url: "about:blank", active: true });
  }
  if (!tab?.id) throw new BridgeError(ERROR_CODES.tabNotFound, "Chrome did not create a tab");
  requireCurrent();
  await addToZCodeGroup(port, tab);
  return await tabInfo(await checkedTab(tab.id));
}

async function attach(port, tabId, requireCurrent) {
  await checkedTab(tabId);
  requireCurrent();
  const owner = debuggees.get(tabId);
  if (owner === port) return;
  if (owner !== undefined) {
    throw new BridgeError(ERROR_CODES.attachFailed, "Another ZCode window is controlling this tab");
  }
  try {
    await chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION);
  } catch (error) {
    throw new BridgeError(
      ERROR_CODES.attachFailed,
      error instanceof Error ? error.message : "Chrome refused to attach the debugger",
    );
  }
  // OW-P077: Chrome 附加期间可能已经断线或切换页面，迟到的调试器不能交给同端口的新连接。
  try {
    requireCurrent();
  } catch (error) {
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
    throw error;
  }
  debuggees.set(tabId, port);
  await checkedTab(tabId);
  void refreshBadge();
}

async function detach(port, tabId) {
  if (debuggees.get(tabId) !== port) return;
  debuggees.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
  void refreshBadge();
}

// OW-P077: 主框架转到受限页面立即解除调试，显式同步 Main，避免沿用已附加状态。
function stopRestrictedTab(tabId) {
  const port = debuggees.get(tabId);
  if (port === undefined) return;
  const link = links.get(port);
  void detach(port, tabId);
  if (link) send(link, {
    type: "event",
    event: "debugger.detached",
    params: { tabId, reason: ERROR_CODES.restrictedUrl },
  });
}

async function dispatch(port, method, params, requireCurrent) {
  switch (method) {
    case "tabs.create":
      return await createTab(port, requireCurrent);
    case "tabs.get":
      return await tabInfo(await checkedTab(requireTabId(params)));
    case "tabs.list": {
      const tabs = await chrome.tabs.query({ windowType: "normal" });
      return await Promise.all(tabs.filter((tab) => typeof tab.id === "number").map(tabInfo));
    }
    case "tabs.activate": {
      const tabId = requireTabId(params);
      await checkedTab(tabId);
      requireCurrent();
      return await tabInfo(await chrome.tabs.update(tabId, { active: true }));
    }
    case "tabs.reveal": {
      const tabId = requireTabId(params);
      await checkedTab(tabId);
      requireCurrent();
      const tab = await chrome.tabs.update(tabId, { active: true });
      requireCurrent();
      await chrome.windows.update(tab.windowId, { focused: true });
      return await tabInfo(await checkedTab(tabId));
    }
    case "tabs.close": {
      const tabId = requireTabId(params);
      await detach(port, tabId);
      requireCurrent();
      await chrome.tabs.remove(tabId).catch(() => undefined);
      return {};
    }
    case "tabs.release": {
      const tabId = requireTabId(params);
      await detach(port, tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      const groupId = await storedNumber(`${GROUP_KEY_PREFIX}${port}`);
      if (tab && groupId !== undefined && tab.groupId === groupId) {
        requireCurrent();
        await chrome.tabs.ungroup(tabId).catch(() => undefined);
      }
      return {};
    }
    case "debugger.attach":
      await attach(port, requireTabId(params), requireCurrent);
      return {};
    case "debugger.detach":
      await detach(port, requireTabId(params));
      return {};
    case "debugger.send": {
      const tabId = requireTabId(params);
      if (debuggees.get(tabId) !== port) {
        throw new BridgeError(ERROR_CODES.notAttached, `ZCode is not controlling tab ${tabId}`);
      }
      if (typeof params.method !== "string" || params.method.length === 0) {
        throw new BridgeError(ERROR_CODES.badRequest, "CDP method is required");
      }
      // OW-P077: 页面可在相邻 CDP 命令间跳转，不能只依赖 attach 时的地址。
      if (params.method === "Page.navigate" && !allowedUrl(params.params?.url)) throw restrictedPage();
      await checkedTab(tabId);
      requireCurrent();
      const target =
        typeof params.sessionId === "string" ? { tabId, sessionId: params.sessionId } : { tabId };
      if (params.method === "Page.navigateToHistoryEntry") {
        const history = await chrome.debugger.sendCommand(target, "Page.getNavigationHistory");
        const entry = history?.entries?.find((item) => item.id === params.params?.entryId);
        requireCurrent();
        if (!allowedUrl(entry?.url)) throw restrictedPage();
      }
      if (debuggees.get(tabId) !== port) {
        throw new BridgeError(ERROR_CODES.notAttached, "Chrome tab is no longer controlled");
      }
      const result = await chrome.debugger.sendCommand(target, params.method, params.params ?? {});
      if (debuggees.get(tabId) !== port) throw restrictedPage();
      return result;
    }
    default:
      throw new BridgeError(ERROR_CODES.badRequest, `Unknown bridge method: ${String(method)}`);
  }
}

function linkForTab(tabId) {
  const port = debuggees.get(tabId);
  return port === undefined ? undefined : links.get(port);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== "number") return;
  const link = linkForTab(source.tabId);
  if (!link) return;
  if (method === "Page.frameNavigated" && !source.sessionId && !params?.frame?.parentId &&
      !allowedUrl(params?.frame?.url)) {
    stopRestrictedTab(source.tabId);
    return;
  }
  send(link, {
    type: "event",
    event: "debugger.event",
    params: {
      tabId: source.tabId,
      ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      method,
      params,
    },
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source.tabId !== "number") return;
  const link = linkForTab(source.tabId);
  debuggees.delete(source.tabId);
  void refreshBadge();
  // reason === "canceled_by_user" means the user clicked Cancel on the debugging bar. Report it as is; Desktop
  // then stops reconnecting silently and has the model ask the user first.
  if (link)
    send(link, {
      type: "event",
      event: "debugger.detached",
      params: { tabId: source.tabId, reason },
    });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const link = linkForTab(tabId);
  debuggees.delete(tabId);
  for (const candidate of links.values()) {
    send(candidate, { type: "event", event: "tabs.removed", params: { tabId } });
  }
  if (link) void refreshBadge();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!debuggees.has(tabId)) return;
  if (!allowedTab(tab)) {
    stopRestrictedTab(tabId);
    return;
  }
  if (!("url" in changeInfo) && !("title" in changeInfo) && !("status" in changeInfo)) return;
  const link = linkForTab(tabId);
  const socket = link?.socket;
  void tabInfo(tab).then((info) => {
    if (link && linkForTab(tabId) === link && link.socket === socket) {
      send(link, { type: "event", event: "tabs.updated", params: info });
    }
  });
});

async function refreshBadge() {
  publishStatus();
  const connected = [...links.values()].some((link) => link.state === "open");
  await chrome.action.setBadgeText({ text: debuggees.size > 0 ? String(debuggees.size) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: connected ? "#2563eb" : "#6b7280" });
}

function connectAll({ resetBackoff = false } = {}) {
  for (const port of BRIDGE_PORTS) {
    const link = linkFor(port);
    if (resetBackoff && link.state === "idle") {
      if (link.timer) clearTimeout(link.timer);
      link.timer = undefined;
      link.attempts = 0;
    }
    if (!link.timer) void connect(port);
  }
}

/**
 * A new service worker instance has no connections, so it should own no debugging sessions. Attaches left by the
 * previous instance keep the debugging bar visible, so clear them here. detach only affects tabs this extension attached.
 */
async function releaseStaleDebuggers() {
  const targets = await chrome.debugger.getTargets().catch(() => []);
  await Promise.all(
    targets
      .filter((target) => target.attached && typeof target.tabId === "number")
      .map((target) => chrome.debugger.detach({ tabId: target.tabId }).catch(() => undefined)),
  );
}

// OpenZWork(OZ-C001)：弹窗订阅 worker 的连接快照。应用名称只用于展示，路由仍按端口处理。
function bridgeStatus() {
  return {
    links: [...links.values()].map(({ port, state, appName }) => ({ port, state, appName })),
    controlledTabs: debuggees.size,
  };
}

function publishStatus() {
  if (!statusPorts.size) return;
  const status = bridgeStatus();
  for (const port of statusPorts) {
    try {
      port.postMessage(status);
    } catch {
      // 弹窗可能已关闭，onDisconnect 尚未到达。
      statusPorts.delete(port);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "zcode-bridge-status") return;
  statusPorts.add(port);
  port.onDisconnect.addListener(() => statusPorts.delete(port));
  publishStatus();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "zcode-bridge-status") {
    sendResponse(bridgeStatus());
    return false;
  }
  if (message?.type === "zcode-bridge-reconnect") {
    void workerReady.then(() => connectAll({ resetBackoff: true }));
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

async function start() {
  await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MINUTES });
  await releaseStaleDebuggers();
  await refreshBadge();
}

// Startup gate: clearing attaches left by the previous worker must finish before any new connection, or it would detach
// tabs that a new connection has just attached. Every entry point that opens a connection waits for it first.
const workerReady = start().catch(() => undefined);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) void workerReady.then(() => connectAll());
});
chrome.runtime.onStartup.addListener(() => void workerReady.then(() => connectAll()));
chrome.runtime.onInstalled.addListener(() => void workerReady.then(() => connectAll()));
void workerReady.then(() => connectAll());

import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
  BrowserResponseMeta,
  BrowserTabSummary,
  BrowserUserTabInfo,
  BrowserViewportSize,
} from "@zcode/shared";
import { executeBrowserCommandOnView } from "../browserCommandExecutor.js";
import { sanitizeBrowserMetaUrl } from "../browserCommandState.js";
import type { ControlledView } from "../browserCommandTypes.js";
import {
  ChromeExtensionRequestError,
  type ChromeExtensionConnection,
} from "./chromeExtensionConnection.js";
import {
  CHROME_EXTENSION_ERROR_CODES,
  chromeExtensionDebuggerDetachedSchema,
  chromeExtensionTabRemovedSchema,
  type ChromeExtensionTabInfo,
} from "./chromeExtensionProtocol.js";
import {
  chromeExtensionCommandHasSideEffects,
  chromeExtensionDescriptor,
} from "./chromeExtensionDescriptor.js";
import { ChromeExtensionTabView, isAllowedExtensionUrl, requireExtensionUrl } from "./chromeExtensionTabView.js";
import type { ChromeExtensionBridgeLogger, ChromeExtensionExecutionContext } from "./contract.js";

const BROWSER_ID_PREFIX = "extension:";
const TAB_ID_PREFIX = "chrome-tab:";
const DEFAULT_VIEWPORT: BrowserViewportSize = { width: 1280, height: 720 };
const USER_CANCELLED_DETACH_REASON = "canceled_by_user";

export interface ChromeExtensionBrowserStatus {
  browserId: string;
  name: string;
  browserName?: string;
  browserVersion?: string;
  extensionVersion: string;
  controlledTabCount: number;
}

export interface ChromeExtensionBrowserBackendOptions {
  logger: ChromeExtensionBridgeLogger;
  resizeScreenshotToCssPixels?: ControlledView["resizeScreenshotToCssPixels"];
}

type TabOwnership = "agent" | "claimed";
type TabLifecycle = NonNullable<BrowserTabSummary["lifecycle"]>;

interface ControlledTab {
  tabId: string;
  view: ChromeExtensionTabView;
  ownership: TabOwnership;
  lifecycle: TabLifecycle;
  /** 用户点了调试提示栏的「取消」。此后不再静默 attach，必须由用户重新同意。 */
  userCancelled: boolean;
  queue: Promise<unknown>;
}

interface SessionState {
  key: string;
  tabs: Map<string, ControlledTab>;
  activeTabId?: string;
}

interface ConnectedBrowser {
  browserId: string;
  generation: number;
  connection: ChromeExtensionConnection;
  sessions: Map<string, SessionState>;
  // OW-P077：未完成页面校验的认领只用于互斥，不属于可操作或可继承的标签。
  attaching: Map<number, ChromeExtensionTabView>;
}

interface PendingRequest {
  controller: AbortController;
  sessionKey: string;
  turnId?: string;
}

type PartialResult = Omit<BrowserCommandResult, "elapsedMs">;

class ExtensionCommandError extends Error {
  constructor(
    readonly code: NonNullable<BrowserCommandResult["error"]>["code"],
    message: string,
  ) {
    super(message);
  }
}

function abortError(): DOMException {
  return new DOMException("Browser command cancelled", "AbortError");
}

function chromeTabIdOf(tabId: string): number | undefined {
  if (!tabId.startsWith(TAB_ID_PREFIX)) return undefined;
  const value = Number(tabId.slice(TAB_ID_PREFIX.length));
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Chrome 扩展 backend（Desktop main 单例）。
 *
 * 状态唯一事实源：哪个会话控制哪个 Chrome tab 只记在这里；扩展只是无状态透传。
 * 页面命令复用内置浏览器的 executeBrowserCommandOnView，tab 生命周期命令在本类实现。
 */
export class ChromeExtensionBrowserBackend {
  readonly #options: ChromeExtensionBrowserBackendOptions;
  readonly #browsers = new Map<string, ConnectedBrowser>();
  readonly #generations = new Map<string, number>();
  readonly #pending = new Map<string, PendingRequest>();
  readonly #listeners = new Set<() => void>();
  /** 断开期间保留的会话归属；同一 profile 重连后恢复，避免模型手里的 tab 全部失效。 */
  readonly #retainedSessions = new Map<string, Map<string, SessionState>>();

  constructor(options: ChromeExtensionBrowserBackendOptions) {
    this.#options = options;
  }

  static isExtensionBrowserId(browserId: string | undefined): boolean {
    return typeof browserId === "string" && browserId.startsWith(BROWSER_ID_PREFIX);
  }

  /**
   * 新扩展连接。同一扩展实例（同一 Chrome profile）重连时代次递增，旧代次的 browser 对象立即失效；
   * 会话与 tab 归属保留（tab 仍在 Chrome 里），下一条命令按需重新 attach。
   */
  attachConnection(connection: ChromeExtensionConnection): void {
    const browserId = `${BROWSER_ID_PREFIX}${connection.hello.instanceId}`;
    const previous = this.#browsers.get(browserId);
    // OW-P077：保留标签页归属，但在途请求与旧队列不得拿到新连接的 view。
    const retained = previous?.sessions ?? this.#retainedSessions.get(browserId);
    this.#retainedSessions.delete(browserId);
    const sessions = new Map<string, SessionState>();
    for (const session of retained?.values() ?? []) {
      const tabs = new Map<string, ControlledTab>();
      for (const tab of session.tabs.values()) {
        tab.view.dispose();
        tabs.set(tab.tabId, { ...tab, queue: Promise.resolve(), view: this.#createView(connection, tab.view.chromeTabId) });
      }
      sessions.set(session.key, { ...session, tabs });
    }
    const generation = (this.#generations.get(browserId) ?? 0) + 1;
    this.#generations.set(browserId, generation);
    const browser: ConnectedBrowser = { browserId, generation, connection, sessions, attaching: new Map() };
    this.#browsers.set(browserId, browser);
    previous?.connection.close();
    connection.onEvent((event, params) => this.#onConnectionEvent(browser, event, params));
    connection.onClose(() => {
      if (this.#browsers.get(browserId) !== browser) return;
      this.#browsers.delete(browserId);
      for (const session of browser.sessions.values()) {
        for (const tab of session.tabs.values()) tab.view.markDetached();
      }
      this.#retainedSessions.set(browserId, browser.sessions);
      this.#options.logger.info(
        `[chrome-extension] disconnected browserId=${browserId} reason=${connection.closeReason ?? "?"}`,
      );
      this.#notify();
    });
    this.#options.logger.info(
      `[chrome-extension] connected browserId=${browserId} generation=${generation}`,
    );
    this.#notify();
  }

  descriptors(): BrowserBackendDescriptor[] {
    return [...this.#browsers.values()].map((browser) =>
      chromeExtensionDescriptor(browser.browserId, browser.generation, browser.connection.hello),
    );
  }

  status(): ChromeExtensionBrowserStatus[] {
    return [...this.#browsers.values()].map((browser) => ({
      browserId: browser.browserId,
      name: chromeExtensionDescriptor(
        browser.browserId,
        browser.generation,
        browser.connection.hello,
      ).name,
      ...(browser.connection.hello.browserName
        ? { browserName: browser.connection.hello.browserName }
        : {}),
      ...(browser.connection.hello.browserVersion
        ? { browserVersion: browser.connection.hello.browserVersion }
        : {}),
      extensionVersion: browser.connection.hello.extensionVersion,
      controlledTabCount: [...browser.sessions.values()].reduce(
        (count, session) => count + session.tabs.size,
        0,
      ),
    }));
  }

  onDescriptorsChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    for (const pending of this.#pending.values()) pending.controller.abort(abortError());
    this.#pending.clear();
    for (const browser of this.#browsers.values()) browser.connection.close();
    this.#browsers.clear();
    this.#retainedSessions.clear();
  }

  async execute(
    context: ChromeExtensionExecutionContext,
    command: BrowserCommand,
  ): Promise<BrowserCommandResult> {
    const startedAt = Date.now();
    const finish = (partial: PartialResult): BrowserCommandResult => ({
      ...partial,
      elapsedMs: Date.now() - startedAt,
    });
    const browser = this.#browsers.get(context.browserId);
    if (!browser || browser.generation !== context.browserGeneration) {
      return finish({
        ok: false,
        error: {
          code: "backend_unavailable",
          message: browser
            ? `Chrome backend '${context.browserId}' generation ${context.browserGeneration} is stale; list browsers again`
            : "The ZCode Chrome extension is not connected. Ask the user to open Chrome with the ZCode extension enabled.",
          sideEffect: "none",
        },
      });
    }
    const sessionKey = this.#sessionKey(context);
    if (command.method === "cancelRequest") {
      const pending = this.#pending.get(command.requestId);
      if (pending?.sessionKey === sessionKey) pending.controller.abort(abortError());
      return finish({ ok: true });
    }
    if (this.#pending.has(context.requestId)) {
      return finish({
        ok: false,
        error: {
          code: "duplicate_request_id",
          message: `browser requestId '${context.requestId}' is already running`,
          sideEffect: "none",
        },
      });
    }
    const controller = new AbortController();
    const pending: PendingRequest = { controller, sessionKey, turnId: context.turnId };
    this.#pending.set(context.requestId, pending);
    let dispatched = false;
    try {
      const session = this.#session(browser, sessionKey);
      const partial = await this.#run(browser, session, context, command, controller.signal, () => {
        dispatched = true;
      });
      return finish(this.#withMeta(browser, session, command, partial));
    } catch (error) {
      const cancelled =
        controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
      const code: NonNullable<BrowserCommandResult["error"]>["code"] = cancelled
        ? "cancelled"
        : error instanceof ExtensionCommandError
          ? error.code
          : error instanceof ChromeExtensionRequestError &&
              error.code === CHROME_EXTENSION_ERROR_CODES.restrictedUrl
            ? "navigation_blocked"
            : error instanceof ChromeExtensionRequestError && error.code === "timeout"
              ? "timeout"
              : error instanceof ChromeExtensionRequestError && error.code === "disconnected"
                ? "backend_unavailable"
                : "execution_error";
      const uncertain =
        dispatched &&
        chromeExtensionCommandHasSideEffects(command) &&
        (cancelled || code === "timeout" || code === "backend_unavailable");
      return finish({
        ok: false,
        error: {
          code,
          message: cancelled
            ? "Browser command cancelled"
            : error instanceof Error
              ? error.message
              : String(error),
          ...(uncertain ? { sideEffect: "uncertain" as const } : {}),
        },
      });
    } finally {
      if (this.#pending.get(context.requestId) === pending) this.#pending.delete(context.requestId);
    }
  }

  #createView(connection: ChromeExtensionConnection, chromeTabId: number): ChromeExtensionTabView {
    return new ChromeExtensionTabView(connection, chromeTabId, {
      resizeScreenshotToCssPixels: this.#options.resizeScreenshotToCssPixels,
    });
  }

  #sessionKey(context: ChromeExtensionExecutionContext): string {
    return [context.workspaceKey, context.remoteSessionId ?? "", context.sessionId].join("\u0000");
  }

  #session(browser: ConnectedBrowser, key: string): SessionState {
    let session = browser.sessions.get(key);
    if (!session) {
      session = { key, tabs: new Map() };
      browser.sessions.set(key, session);
    }
    return session;
  }

  #ownerOf(browser: ConnectedBrowser, chromeTabId: number): SessionState | undefined {
    for (const session of browser.sessions.values()) {
      if (session.tabs.has(`${TAB_ID_PREFIX}${chromeTabId}`)) return session;
    }
    return undefined;
  }

  async #run(
    browser: ConnectedBrowser,
    session: SessionState,
    context: ChromeExtensionExecutionContext,
    command: BrowserCommand,
    signal: AbortSignal,
    markDispatched: () => void,
  ): Promise<PartialResult> {
    switch (command.method) {
      case "list":
        return { ok: true, tabs: await this.#summaries(browser, session) };
      case "newTab": {
        markDispatched();
        const tab = await this.#createTab(browser, session, signal);
        return { ok: true, tab: await this.#summary(session, tab) };
      }
      case "activateTab": {
        const tab = this.#requireTab(session, command.tabId);
        await this.#checkPage(browser, tab.view.chromeTabId, signal);
        markDispatched();
        await browser.connection.request(
          "tabs.activate",
          { tabId: tab.view.chromeTabId },
          { signal },
        );
        session.activeTabId = tab.tabId;
        return { ok: true, tab: await this.#summary(session, tab) };
      }
      case "close": {
        const tab = this.#requireTab(session, command.tabId ?? session.activeTabId);
        markDispatched();
        await this.#dropTab(browser, session, tab, tab.ownership === "agent" ? "close" : "release");
        return { ok: true };
      }
      case "listUserTabs":
        return { ok: true, userTabs: await this.#userTabs(browser) };
      case "claimTab": {
        markDispatched();
        const tab = await this.#claimTab(browser, session, command.tabId, signal);
        return { ok: true, tab: await this.#summary(session, tab) };
      }
      case "finalizeTabs": {
        // 与内置浏览器同一产品语义：keep 是状态标记集合，不是清理白名单；遗漏的 tab 不关闭。
        const keep = new Map(command.keep.map((entry) => [entry.tabId, entry.status]));
        const unknown = [...keep.keys()].filter((tabId) => !session.tabs.has(tabId));
        if (unknown.length > 0) {
          throw new ExtensionCommandError(
            "backend_unavailable",
            `cannot finalize unknown tab(s): ${unknown.join(", ")}`,
          );
        }
        for (const [tabId, status] of keep) {
          const tab = session.tabs.get(tabId);
          if (!tab) continue;
          tab.lifecycle = status;
          // 交付/交接后 ZCode 不再操作它：解除调试，Chrome 的调试提示栏随之消失。
          await tab.view.detach();
        }
        return { ok: true };
      }
      case "finalize": {
        const tab = this.#requireTab(session, command.tabId ?? session.activeTabId);
        tab.lifecycle = command.deliverable === false ? "active" : "deliverable";
        if (tab.lifecycle === "deliverable") await tab.view.detach();
        return { ok: true };
      }
      case "markDeliverable":
      case "markHandoff": {
        const tab = this.#requireTab(session, command.tabId);
        tab.lifecycle = command.method === "markDeliverable" ? "deliverable" : "handoff";
        return { ok: true };
      }
      case "nameSession":
        return { ok: true };
      case "turnEnded": {
        for (const [requestId, pending] of this.#pending) {
          if (requestId === context.requestId) continue;
          if (
            pending.sessionKey === session.key &&
            (!command.turnId || pending.turnId === command.turnId)
          ) {
            pending.controller.abort(abortError());
          }
        }
        // 回合结束即解除调试：Chrome 的「正在调试此浏览器」提示栏只在 ZCode 真正操作时出现。
        // tab 与会话归属保留，下一条命令按需重新 attach。
        await Promise.all([...session.tabs.values()].map(async (tab) => tab.view.detach()));
        return { ok: true };
      }
      case "closeSession": {
        for (const [requestId, pending] of this.#pending) {
          if (requestId !== context.requestId && pending.sessionKey === session.key) {
            pending.controller.abort(abortError());
          }
        }
        for (const tab of session.tabs.values()) {
          await this.#dropTab(
            browser,
            session,
            tab,
            command.closeTabs && tab.ownership === "agent" ? "close" : "detach",
          );
        }
        browser.sessions.delete(session.key);
        return { ok: true };
      }
      case "getDialog": {
        const tab = await this.#tabForCommand(browser, session, command.tabId, signal);
        return { ok: true, dialog: tab.view.dialog };
      }
      case "handleDialog": {
        const tab = await this.#tabForCommand(browser, session, command.tabId, signal);
        if (!tab.view.dialog) {
          throw new ExtensionCommandError(
            "execution_error",
            "No JavaScript dialog is pending for this tab",
          );
        }
        markDispatched();
        await tab.view.cdp.send("Page.handleJavaScriptDialog", {
          accept: command.accept,
          ...(command.promptText === undefined ? {} : { promptText: command.promptText }),
        });
        tab.view.clearDialog();
        return { ok: true };
      }
      case "browserViewportSet": {
        const tab = await this.#tabForCommand(browser, session, command.tabId, signal);
        markDispatched();
        await tab.view.cdp.send("Emulation.setDeviceMetricsOverride", {
          width: command.width,
          height: command.height,
          deviceScaleFactor: 0,
          mobile: false,
        });
        return { ok: true };
      }
      case "browserViewportReset": {
        const tab = await this.#tabForCommand(browser, session, command.tabId, signal);
        markDispatched();
        await tab.view.cdp.send("Emulation.clearDeviceMetricsOverride");
        return { ok: true };
      }
      case "playwrightWaitForTimeout": {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, command.timeoutMs);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(abortError());
            },
            { once: true },
          );
        });
        return { ok: true };
      }
      case "browserVisibilityGet":
      case "browserVisibilitySet":
      case "capabilities":
      case "recordingStart":
      case "recordingStatus":
      case "recordingCancel":
      case "openScope":
      case "releaseScope":
        return {
          ok: false,
          error: {
            code: "capability_unsupported",
            message: `Browser command '${command.method}' is not available for Chrome`,
            sideEffect: "none",
          },
        };
      default: {
        if (command.method === "navigate" && !isAllowedExtensionUrl(command.url)) {
          return {
            ok: false,
            error: { code: "navigation_blocked", message: `Blocked URL: ${command.url}` },
          };
        }
        const tab = await this.#tabForCommand(
          browser,
          session,
          "tabId" in command ? command.tabId : undefined,
          signal,
        );
        return await this.#enqueue(tab, async () => {
          this.#assertOwnership(browser, session, tab, signal);
          await tab.view.refresh();
          this.#assertOwnership(browser, session, tab, signal);
          markDispatched();
          const result = await executeBrowserCommandOnView(tab.view, command, { signal });
          const { elapsedMs: _elapsedMs, ...partial } = result;
          return partial;
        });
      }
    }
  }

  /** 同一个 tab 的页面命令串行执行，避免两条命令交错发送 CDP Input 事件。 */
  async #enqueue<T>(tab: ControlledTab, task: () => Promise<T>): Promise<T> {
    const run = tab.queue.then(task, task);
    tab.queue = run.catch(() => undefined);
    return await run;
  }

  #requireTab(session: SessionState, tabId: string | undefined): ControlledTab {
    const tab = tabId ? session.tabs.get(tabId) : undefined;
    if (!tab) {
      throw new ExtensionCommandError(
        "backend_unavailable",
        tabId
          ? `Chrome tab '${tabId}' is not controlled by this session`
          : "No Chrome tab is selected",
      );
    }
    return tab;
  }

  // OW-P077：等待队列或查询页面期间，用户可能已经交还标签，不能自动再次附加。
  #assertOwnership(browser: ConnectedBrowser, session: SessionState, tab: ControlledTab, signal: AbortSignal): void {
    if (signal.aborted) throw abortError();
    if (tab.userCancelled)
      throw new ExtensionCommandError("backend_unavailable", "The user stopped Chrome tab control. Ask the user before trying again.");
    if (this.#browsers.get(browser.browserId) !== browser || session.tabs.get(tab.tabId) !== tab)
      throw new ExtensionCommandError("backend_unavailable", "Chrome tab ownership changed. List tabs again.");
  }

  async #tabForCommand(
    browser: ConnectedBrowser,
    session: SessionState,
    tabId: string | undefined,
    signal: AbortSignal,
  ): Promise<ControlledTab> {
    const tab = tabId
      ? this.#requireTab(session, tabId)
      : session.activeTabId
        ? session.tabs.get(session.activeTabId)
        : undefined;
    const target = tab ?? (await this.#createTab(browser, session, signal));
    this.#assertOwnership(browser, session, target, signal);
    try {
      await this.#checkPage(browser, target.view.chromeTabId, signal);
      this.#assertOwnership(browser, session, target, signal);
      await target.view.ensureAttached();
    } catch (error) {
      if (
        error instanceof ChromeExtensionRequestError &&
        error.code === CHROME_EXTENSION_ERROR_CODES.tabNotFound
      ) {
        if (session.tabs.get(target.tabId) === target) session.tabs.delete(target.tabId);
        target.view.dispose();
        throw new ExtensionCommandError(
          "backend_unavailable",
          `Chrome tab '${target.tabId}' was closed`,
        );
      }
      throw error;
    }
    return target;
  }

  async #createTab(
    browser: ConnectedBrowser,
    session: SessionState,
    signal: AbortSignal,
  ): Promise<ControlledTab> {
    const info = await browser.connection.request("tabs.create", {}, { signal });
    requireExtensionUrl(info.url);
    return await this.#attachTab(browser, session, info.tabId, "agent", signal);
  }

  // OW-P077: 标签页可由用户切换页面。已有会话和重新附加都必须依据实时地址授权。
  async #checkPage(browser: ConnectedBrowser, tabId: number, signal: AbortSignal): Promise<void> {
    const info = await browser.connection.request("tabs.get", { tabId }, { signal });
    if (signal.aborted) throw abortError();
    if (this.#browsers.get(browser.browserId) !== browser)
      throw new ExtensionCommandError("backend_unavailable", "Chrome connection changed. List tabs again.");
    requireExtensionUrl(info.url);
  }

  async #claimTab(
    browser: ConnectedBrowser,
    session: SessionState,
    tabId: string,
    signal: AbortSignal,
  ): Promise<ControlledTab> {
    const chromeTabId = chromeTabIdOf(tabId);
    if (chromeTabId === undefined) {
      throw new ExtensionCommandError("backend_unavailable", `Unknown Chrome tab id '${tabId}'`);
    }
    // OW-P077: 异步读取之后再判归属，避免并发认领都通过检查。
    await this.#checkPage(browser, chromeTabId, signal);
    const owner = this.#ownerOf(browser, chromeTabId);
    if (owner && owner !== session) {
      throw new ExtensionCommandError(
        "backend_unavailable",
        `Chrome tab '${tabId}' is already controlled by another ZCode task`,
      );
    }
    const existing = session.tabs.get(tabId);
    if (existing) return existing;
    return await this.#attachTab(browser, session, chromeTabId, "claimed", signal);
  }

  // OW-P077: 新建与认领走同一条清理路径，避免附加期间跳转被拒后留下调试器或会话归属。
  async #attachTab(
    browser: ConnectedBrowser,
    session: SessionState,
    chromeTabId: number,
    ownership: TabOwnership,
    signal: AbortSignal,
  ): Promise<ControlledTab> {
    if (signal.aborted) throw abortError();
    if (this.#browsers.get(browser.browserId) !== browser || browser.attaching.has(chromeTabId) || this.#ownerOf(browser, chromeTabId))
      throw new ExtensionCommandError("backend_unavailable", "Chrome tab is unavailable. List tabs again.");
    const view = this.#createView(browser.connection, chromeTabId);
    browser.attaching.set(chromeTabId, view);
    try {
      await view.refresh(); // 第一次读取经 cdp.send 完成 attach 与 Page.enable。
      if (signal.aborted) throw abortError();
      if (this.#browsers.get(browser.browserId) !== browser || browser.sessions.get(session.key) !== session || !view.attached)
        throw new ExtensionCommandError("backend_unavailable", "Chrome tab ownership changed. List tabs again.");
      const tab: ControlledTab = {
        tabId: `${TAB_ID_PREFIX}${chromeTabId}`,
        view, ownership, lifecycle: "active",
        userCancelled: false, queue: Promise.resolve(),
      };
      session.tabs.set(tab.tabId, tab);
      session.activeTabId = tab.tabId;
      return tab;
    } catch (error) {
      await view.detach();
      view.dispose();
      throw error;
    } finally {
      browser.attaching.delete(chromeTabId);
    }
  }

  async #dropTab(
    browser: ConnectedBrowser,
    session: SessionState,
    tab: ControlledTab,
    mode: "close" | "release" | "detach",
  ): Promise<void> {
    session.tabs.delete(tab.tabId);
    if (session.activeTabId === tab.tabId) session.activeTabId = [...session.tabs.keys()].at(-1);
    const chromeTabId = tab.view.chromeTabId;
    tab.view.dispose();
    if (mode === "close") {
      await browser.connection.request("tabs.close", { tabId: chromeTabId });
    } else if (mode === "release") {
      await browser.connection.request("tabs.release", { tabId: chromeTabId });
    } else {
      await browser.connection.request("debugger.detach", { tabId: chromeTabId });
    }
  }

  async #userTabs(browser: ConnectedBrowser): Promise<BrowserUserTabInfo[]> {
    const tabs = await browser.connection.request("tabs.list", {});
    return tabs
      .filter((tab) => !browser.attaching.has(tab.tabId) && !this.#ownerOf(browser, tab.tabId) && isAllowedExtensionUrl(tab.url))
      .map((tab) => ({
        id: `${TAB_ID_PREFIX}${tab.tabId}`,
        ...(tab.url ? { url: tab.url } : {}),
        ...(tab.title ? { title: tab.title } : {}),
        ...(tab.groupTitle ? { tabGroup: tab.groupTitle } : {}),
        ...(typeof tab.lastAccessed === "number"
          ? { lastOpened: new Date(tab.lastAccessed).toISOString() }
          : {}),
      }));
  }

  async #summary(
    session: SessionState,
    tab: ControlledTab,
    info?: ChromeExtensionTabInfo,
  ): Promise<BrowserTabSummary> {
    const viewport = tab.view.attached
      ? await tab.view.viewport().catch(() => undefined)
      : info?.width && info.height
        ? { width: info.width, height: info.height }
        : undefined;
    return {
      tabId: tab.tabId,
      // 未 attach 时（回合结束后用户可能自己操作过这个 tab）以 Chrome 的实时 tab 信息为准。
      url: tab.view.attached || !info ? tab.view.url : info.url,
      title: tab.view.attached || !info ? tab.view.title : info.title,
      viewport: viewport ?? DEFAULT_VIEWPORT,
      ...(session.activeTabId === tab.tabId ? { active: true } : {}),
      lifecycle: tab.lifecycle,
    };
  }

  /** list 先读 Chrome 的真实 tab 列表：断线期间被用户关掉的 tab 在这里移出会话，不返回幽灵 tab。 */
  async #summaries(browser: ConnectedBrowser, session: SessionState): Promise<BrowserTabSummary[]> {
    const live = new Map(
      (await browser.connection.request("tabs.list", {})).map((info) => [info.tabId, info]),
    );
    for (const tab of session.tabs.values()) {
      if (live.has(tab.view.chromeTabId)) continue;
      session.tabs.delete(tab.tabId);
      tab.view.dispose();
      if (session.activeTabId === tab.tabId) session.activeTabId = [...session.tabs.keys()].at(-1);
    }
    return await Promise.all(
      [...session.tabs.values()]
        .filter((tab) => isAllowedExtensionUrl(live.get(tab.view.chromeTabId)?.url ?? ""))
        .map(async (tab) => this.#summary(session, tab, live.get(tab.view.chromeTabId))),
    );
  }

  #withMeta(
    browser: ConnectedBrowser,
    session: SessionState,
    command: BrowserCommand,
    partial: PartialResult,
  ): PartialResult {
    const tabId =
      partial.tab?.tabId ??
      ("tabId" in command && command.tabId ? command.tabId : session.activeTabId);
    const tab = tabId ? session.tabs.get(tabId) : undefined;
    const currentUrl = tab ? sanitizeBrowserMetaUrl(tab.view.url) : undefined;
    const meta: BrowserResponseMeta = {
      browserUse: true,
      backendType: "extension",
      browserId: browser.browserId,
      browserGeneration: browser.generation,
      openTabIds: [...session.tabs.keys()],
      ...(tab ? { tabId: tab.tabId, lifecycle: tab.lifecycle } : {}),
      ...(currentUrl ? { currentUrl } : {}),
    };
    return { ...partial, meta };
  }

  #onConnectionEvent(browser: ConnectedBrowser, event: string, params: unknown): void {
    if (this.#browsers.get(browser.browserId) !== browser) return;
    if (event === "debugger.detached") {
      const parsed = chromeExtensionDebuggerDetachedSchema.safeParse(params);
      if (!parsed.success) return;
      browser.attaching.get(parsed.data.tabId)?.markDetached();
      const owner = this.#ownerOf(browser, parsed.data.tabId);
      const tab = owner?.tabs.get(`${TAB_ID_PREFIX}${parsed.data.tabId}`);
      if (!tab) return;
      tab.view.markDetached();
      if (parsed.data.reason === USER_CANCELLED_DETACH_REASON) tab.userCancelled = true;
      this.#options.logger.info(
        `[chrome-extension] debugger detached tab=${tab.tabId} reason=${parsed.data.reason ?? "?"}`,
      );
      return;
    }
    if (event === "tabs.removed") {
      const parsed = chromeExtensionTabRemovedSchema.safeParse(params);
      if (!parsed.success) return;
      browser.attaching.get(parsed.data.tabId)?.markDetached();
      const owner = this.#ownerOf(browser, parsed.data.tabId);
      const tabId = `${TAB_ID_PREFIX}${parsed.data.tabId}`;
      const tab = owner?.tabs.get(tabId);
      if (!owner || !tab) return;
      owner.tabs.delete(tabId);
      tab.view.dispose();
      if (owner.activeTabId === tabId) owner.activeTabId = [...owner.tabs.keys()].at(-1);
    }
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#options.logger.warn(
          `[chrome-extension] descriptor listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

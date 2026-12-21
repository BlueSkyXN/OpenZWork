import type { BrowserDialog } from "@zcode/shared";
import type { ControlledView, ControlledViewKeyInputEvent } from "../browserCommandTypes.js";
import { ChromeExtensionRequestError, type ChromeExtensionConnection } from "./chromeExtensionConnection.js";
import { isAllowedBrowserUrl } from "../browserCommandState.js";
import { CHROME_EXTENSION_ERROR_CODES, chromeExtensionDebuggerEventSchema } from "./chromeExtensionProtocol.js";

// OW-P077: 扩展额外禁止调试 Chrome 商店。认领、页面执行与历史导航共用内置浏览器的协议白名单。
export function isAllowedExtensionUrl(url: string): boolean {
  return isAllowedBrowserUrl(url) && new URL(url).hostname !== "chromewebstore.google.com";
}

export function requireExtensionUrl(url: string): void {
  if (!isAllowedExtensionUrl(url)) {
    throw new ChromeExtensionRequestError(
      "Chrome does not allow controlling this page",
      CHROME_EXTENSION_ERROR_CODES.restrictedUrl,
      false,
    );
  }
}

/** 导航等待 load 事件的上限；与内置浏览器 settleNavigation 的预算一致，由 executor 外层再竞速。 */
const NAVIGATION_LOAD_TIMEOUT_MS = 30_000;

interface NavigationHistory {
  currentIndex?: number;
  entries?: Array<{ url?: string; title?: string }>;
}

interface RuntimeEvaluateResult {
  result?: { value?: unknown; type?: string; description?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

type LoadWaiter = { resolve: () => void; reject: (error: Error) => void };

/**
 * 把一个由扩展 chrome.debugger 控制的 Chrome tab 适配成内置浏览器 executor 使用的 ControlledView。
 *
 * executor 的 getURL/getTitle/canGoBack 是同步接口，这里维护一份缓存：每次命令执行前由 backend
 * 调用 refresh()，导航完成后再刷新一次，事件（frameNavigated）只做增量更新。缓存的唯一来源是
 * CDP `Page.getNavigationHistory`，不读扩展推送的 tabs.updated，避免两路数据互相覆盖。
 */
export class ChromeExtensionTabView implements ControlledView {
  readonly dispatchKeysViaCdp = true;
  readonly normalizeScreenshotToCssPixels = true;
  readonly resizeScreenshotToCssPixels: ControlledView["resizeScreenshotToCssPixels"];
  readonly #connection: ChromeExtensionConnection;
  readonly #loadWaiters = new Set<LoadWaiter>();
  #url = "about:blank";
  #title = "";
  #canGoBack = false;
  #canGoForward = false;
  #attached = false;
  #attachmentVersion = 0;
  #detaching: Promise<void> | undefined;
  #attaching: Promise<void> | undefined;
  #dialog: BrowserDialog | null = null;
  #unsubscribe: (() => void) | undefined;

  constructor(
    connection: ChromeExtensionConnection,
    readonly chromeTabId: number,
    options: { resizeScreenshotToCssPixels?: ControlledView["resizeScreenshotToCssPixels"] } = {},
  ) {
    this.#connection = connection;
    this.resizeScreenshotToCssPixels = options.resizeScreenshotToCssPixels;
    this.#unsubscribe = connection.onEvent((event, params) => this.#onEvent(event, params));
  }

  get attached(): boolean {
    return this.#attached;
  }

  get dialog(): BrowserDialog | null {
    return this.#dialog;
  }

  get url(): string {
    return this.#url;
  }

  get title(): string {
    return this.#title;
  }

  readonly webContents = {
    loadURL: (url: string) => this.#navigate(url),
    getURL: () => this.#url,
    getTitle: () => this.#title,
    canGoBack: () => this.#canGoBack,
    canGoForward: () => this.#canGoForward,
    goBack: () => void this.#goHistory(-1).catch(() => undefined),
    goForward: () => void this.#goHistory(1).catch(() => undefined),
    reload: () => void this.cdp.send("Page.reload").catch(() => undefined),
    executeJavaScript: (script: string) => this.#evaluate(script),
    sendInputEvent: (_event: ControlledViewKeyInputEvent) => {
      // dispatchKeysViaCdp=true 时 executor 不会走到这里；保留实现只为满足接口。
    },
  };

  readonly cdp = {
    send: async (method: string, params?: unknown, sessionId?: string): Promise<unknown> => {
      await this.ensureAttached();
      return await this.#connection.request("debugger.send", {
        tabId: this.chromeTabId,
        method,
        ...(params === undefined ? {} : { params }),
        ...(sessionId ? { sessionId } : {}),
      });
    },
  };

  /** attach 后必须开启 Page 域：导航等待 loadEventFired、弹窗跟踪都依赖 Page 事件。 */
  async ensureAttached(): Promise<void> {
    if (this.#detaching) await this.#detaching;
    if (!this.#unsubscribe) throw new Error("Chrome tab is no longer controlled");
    if (this.#attached) return;
    // OW-P077：Page.enable 也是附加的一部分。交还与初始化交错时先释放旧附件，
    // 不能让迟到的成功回执把页面重新标为受控。
    const version = this.#attachmentVersion;
    const check = () => {
      if (version !== this.#attachmentVersion) throw new Error("Chrome tab debugger detached");
    };
    this.#attaching ??= (async () => {
      await this.#connection.request("debugger.attach", { tabId: this.chromeTabId });
      try {
        check();
        await this.#connection.request("debugger.send", {
          tabId: this.chromeTabId,
          method: "Page.enable",
        });
        check();
        this.#attached = true;
      } catch (error) {
        await this.#releaseDebugger();
        throw error;
      }
    })().finally(() => {
      this.#attaching = undefined;
    });
    await this.#attaching;
  }

  async #releaseDebugger(): Promise<void> {
    await this.#connection.request("debugger.detach", { tabId: this.chromeTabId }).catch(() => undefined);
  }

  async detach(): Promise<void> {
    if (this.#detaching) return this.#detaching;
    const attached = this.#attached;
    this.markDetached();
    const release = attached ? this.#releaseDebugger() : this.#attaching?.catch(() => undefined);
    if (!release) return;
    this.#detaching = release.finally(() => { this.#detaching = undefined; });
    await this.#detaching;
  }

  /** 由 backend 在扩展上报 debugger.detached 时调用；不再发请求，只同步本地状态。 */
  markDetached(): void {
    this.#attachmentVersion++;
    this.#attached = false;
    this.#rejectLoadWaiters(new Error("Chrome tab debugger detached"));
  }

  dispose(): void {
    this.#attachmentVersion++;
    this.#attached = false;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#rejectLoadWaiters(new Error("Chrome tab is no longer controlled"));
  }

  clearDialog(): void {
    this.#dialog = null;
  }

  async refresh(): Promise<void> {
    const history = (await this.cdp.send("Page.getNavigationHistory")) as NavigationHistory;
    const entries = history.entries ?? [];
    const index = history.currentIndex ?? entries.length - 1;
    const current = entries[index];
    // OW-P077: 附加后页面可能已经跳转，不能把受限页面留在下一条命令的缓存中。
    try {
      requireExtensionUrl(current?.url ?? "");
    } catch (error) {
      await this.detach();
      throw error;
    }
    if (current?.url) this.#url = current.url;
    this.#title = current?.title ?? this.#title;
    this.#canGoBack = isAllowedExtensionUrl(entries[index - 1]?.url ?? "");
    this.#canGoForward = isAllowedExtensionUrl(entries[index + 1]?.url ?? "");
  }

  async viewport(): Promise<{ width: number; height: number } | undefined> {
    const metrics = (await this.cdp.send("Page.getLayoutMetrics")) as {
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    };
    const width = metrics.cssLayoutViewport?.clientWidth;
    const height = metrics.cssLayoutViewport?.clientHeight;
    return typeof width === "number" && typeof height === "number" && width > 0 && height > 0
      ? { width: Math.round(width), height: Math.round(height) }
      : undefined;
  }

  async #navigate(url: string): Promise<void> {
    await this.ensureAttached();
    const loaded = new Promise<void>((resolve, reject) => {
      const waiter: LoadWaiter = {
        resolve: () => {
          clearTimeout(timer);
          this.#loadWaiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          this.#loadWaiters.delete(waiter);
          reject(error);
        },
      };
      const timer = setTimeout(
        () =>
          waiter.reject(new Error(`Navigation timed out after ${NAVIGATION_LOAD_TIMEOUT_MS}ms`)),
        NAVIGATION_LOAD_TIMEOUT_MS,
      );
      this.#loadWaiters.add(waiter);
    });
    // 等待者必须先于 Page.navigate 登记，否则快页面的 loadEventFired 会在登记前到达。
    loaded.catch(() => undefined);
    let result: { errorText?: string; loaderId?: string };
    try {
      result = (await this.cdp.send("Page.navigate", { url })) as typeof result;
    } catch (error) {
      this.#rejectLoadWaiters(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    if (result.errorText) {
      this.#rejectLoadWaiters(new Error(`net::${result.errorText}`));
      await this.refresh().catch(() => undefined);
      // 保持与 Electron loadURL 一致的错误文本（如 net::ERR_ABORTED），executor 依赖它判断是否已提交。
      throw new Error(`Navigation failed: net::${result.errorText} (${url})`);
    }
    if (!result.loaderId) {
      // 同文档导航（hash/pushState）不会再触发 load 事件。
      this.#rejectLoadWaiters(new Error("same-document navigation"));
      await this.refresh();
      return;
    }
    await loaded;
    await this.refresh();
  }

  async #goHistory(delta: -1 | 1): Promise<void> {
    const history = (await this.cdp.send("Page.getNavigationHistory")) as NavigationHistory & {
      entries?: Array<{ id?: number }>;
    };
    const target = (history.entries ?? [])[(history.currentIndex ?? 0) + delta] as
      | { id?: number; url?: string }
      | undefined;
    if (typeof target?.id !== "number") return;
    // OW-P077: 点击历史导航前按最新 entry 再检查一次，不能沿用上次刷新的结果。
    requireExtensionUrl(target.url ?? "");
    await this.cdp.send("Page.navigateToHistoryEntry", { entryId: target.id });
  }

  async #evaluate(script: string): Promise<unknown> {
    const response = (await this.cdp.send("Runtime.evaluate", {
      expression: script,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })) as RuntimeEvaluateResult;
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          "Script evaluation failed",
      );
    }
    return response.result?.value;
  }

  #rejectLoadWaiters(error: Error): void {
    for (const waiter of this.#loadWaiters) waiter.reject(error);
  }

  #onEvent(event: string, params: unknown): void {
    if (event !== "debugger.event") return;
    const parsed = chromeExtensionDebuggerEventSchema.safeParse(params);
    if (!parsed.success || parsed.data.tabId !== this.chromeTabId || parsed.data.sessionId) return;
    const payload = (parsed.data.params ?? {}) as Record<string, unknown>;
    switch (parsed.data.method) {
      case "Page.loadEventFired":
        for (const waiter of this.#loadWaiters) waiter.resolve();
        return;
      case "Page.frameNavigated": {
        const frame = payload.frame as { parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId && typeof frame.url === "string") {
          if (!isAllowedExtensionUrl(frame.url)) void this.detach();
          else this.#url = frame.url;
        }
        return;
      }
      case "Page.javascriptDialogOpening": {
        const type = payload.type;
        if (
          type === "alert" ||
          type === "confirm" ||
          type === "prompt" ||
          type === "beforeunload"
        ) {
          this.#dialog = {
            type,
            message: typeof payload.message === "string" ? payload.message : "",
            ...(typeof payload.defaultPrompt === "string" && payload.defaultPrompt
              ? { defaultPrompt: payload.defaultPrompt }
              : {}),
          };
        }
        return;
      }
      case "Page.javascriptDialogClosed":
        this.#dialog = null;
        return;
      default:
        return;
    }
  }
}

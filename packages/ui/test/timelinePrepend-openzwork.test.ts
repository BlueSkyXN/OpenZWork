// @vitest-environment jsdom
import { createElement, createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import type { ConversationTurnNavigatorHydrationResult } from "@/v4/conversationTurnNavigatorHelpers.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rows = Array.from({ length: 30 }, (_, i): ConversationRow[] => {
  const id = 3 * i + 1;
  const base = { turnId: "turn-" + i, createdAt: id, createdAtSeq: id };
  return [
    {
      ...base,
      rowId: id,
      kind: "turnHeader",
      origin: "userInput",
      executionKind: "agent",
      state: "completedSuccess",
      startedAt: id,
      endedAt: id + 1,
    },
    { ...base, rowId: id + 1, kind: "userInput", origin: "realUser", text: "问题 " + i },
    { ...base, rowId: id + 2, kind: "assistantText", state: "complete", text: "答复 " + i },
  ];
}).flat();

function virtualStart(turn: HTMLElement) {
  return Number(turn.style.transform.match(/translateY\(([-.\d]+)px\)/)?.[1]);
}

it.each([
  { phase: "滚动中", tailHeight: 280, distance: 1400 },
  { phase: "静止后", tailHeight: 280, distance: 1400 },
  { phase: "阅读末轮长答复时", tailHeight: 1280, distance: 420 },
  { phase: "目录跳转后", tailHeight: 280, distance: 420, navigate: true },
  { phase: "目录跳转后继续滚动时", tailHeight: 280, distance: 420, navigate: true, move: 760 },
  { phase: "查找后点击目录", tailHeight: 280, distance: 420, action: "目录" },
  { phase: "查找后滚动再点击目录", tailHeight: 280, distance: 420, action: "目录", move: 760 },
  { phase: "查找后点击回底", tailHeight: 280, distance: 420, action: "回底" },
  { phase: "查找后窗格请求回底", tailHeight: 280, distance: 420, action: "回底", host: true },
])(
  "OW-P126 / OW-P127：$phase 补齐历史，保持最新阅读位置或跟随",
  async ({ phase, tailHeight, distance, navigate, move, action, host }) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    // jsdom 没有布局。实测回合比一屏的估算值短，前插会同时改变旧窗口的测量范围。
    if (action) vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(940);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute("data-row-id")) {
          const turn = this.closest<HTMLElement>("[data-v4-turn-unit]");
          const timeline = this.closest<HTMLElement>("[data-v4-timeline-scroll]");
          if (turn && timeline) {
            return new DOMRect(0, virtualStart(turn) + 56 - timeline.scrollTop, 800, 40);
          }
        }
        if (this.hasAttribute("data-v4-live-tail")) return new DOMRect(0, 0, 940, tailHeight);
        return new DOMRect(0, 0, 940, this.hasAttribute("data-v4-turn-unit") ? 280 : 600);
      },
    );
    const context = {
      workspacePath: "/project",
      theme: "light" as const,
      codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
    };
    const locate = createRef<(target: { unitIndex: number; rowId: number }) => void>();
    const focusLatest = createRef<() => void>();
    let findQuery = "";
    const display = (loadingOlder: boolean, navigation = 0) =>
      createElement(ZCodeIntlProvider, {
        initialLocale: "zh-CN",
        children: createElement(ConversationTimeline, {
          sessionKey: "reading",
          scrollToQueryActionRef: locate,
          scrollToBottomActionRef: focusLatest,
          conversationFindQuery: findQuery,
          conversationFindActiveIndex: 0,
          conversationFindNavigationRequestId: navigation,
          rowContext: context,
          rows: loadingOlder ? rows.slice(-45) : rows,
          totalCount: rows.length,
          canLoadOlder: loadingOlder,
          loadingOlder,
        }),
      });
    const view = render(display(true), { wrapper: TooltipProvider });
    const root = screen.getByTestId("v4-timeline");
    const history = root.querySelector<HTMLElement>("[data-v4-timeline-virtual-history]")!;
    Object.defineProperty(root, "scrollHeight", {
      get: () => parseFloat(history.style.height) + tailHeight,
    });
    Object.defineProperty(root, "scrollTo", {
      value: ({ top }: ScrollToOptions) => {
        if (top !== undefined) root.scrollTop = top;
      },
    });
    // jsdom 不派发原生 scroll；测高改写位置时补发对应的通知。
    const scroll = async (top: number) => {
      root.scrollTop = top;
      for (let i = 0; i < 3; i++) {
        const before = root.scrollTop;
        fireEvent.scroll(root);
        await act(async () => {});
        if (root.scrollTop === before) return;
      }
      throw new Error("测高后滚动位置仍未稳定");
    };
    await scroll(root.scrollHeight - 600);
    fireEvent.wheel(root, { deltaY: -distance });
    // jsdom 不会把程序化贴底的 scrollTop 自动钳制到最大可滚动距离。
    await scroll(Math.min(root.scrollTop, root.scrollHeight - 600) - distance);
    // 等虚拟列表结束滚动。静止时挂载的行会同步测高。
    if (phase !== "滚动中") act(() => vi.runOnlyPendingTimers());
    const frame = async () => {
      act(() => vi.advanceTimersToNextFrame());
      await scroll(root.scrollTop);
    };
    // OW-P126：通过实际按钮交接查找后的阅读位置，不能只模拟滚动版本变化。
    if (action) {
      findQuery = "答复 19";
      view.rerender(display(true));
      await scroll(root.scrollTop);
      await frame();
      await frame();
      expect(root.querySelector('[data-row-id="60"]')?.getBoundingClientRect().top).toBe(56);
      if (move) {
        fireEvent.wheel(root, { deltaY: move });
        await scroll(root.scrollTop + move);
      }
      if (action === "回底") {
        // OW-P126：直发获接受和点击立即发送走窗格的回底动作。
        if (host) act(() => focusLatest.current!());
        else fireEvent.click(screen.getByTestId("v4-timeline-bottom"));
        await scroll(root.scrollHeight - 600);
      } else {
        fireEvent.click(document.querySelector('button[data-query-row-id="80"]')!);
        await scroll(root.scrollTop);
        await frame();
        await frame();
        expect(root.querySelector('[data-row-id="80"]')?.getBoundingClientRect().top).toBe(0);
      }
    }
    if (navigate) {
      // OW-P127：目录先按回合下标挂载，再精确对齐问题行。补页后此下标已属于另一轮。
      const query = '[data-row-id="68"]';
      expect(root.querySelector(query)).toBeNull();
      act(() => locate.current!({ unitIndex: 7, rowId: 68 }));
      await scroll(root.scrollTop);
      await frame();
      await frame();
      expect(root.querySelector(query)?.getBoundingClientRect().top).toBe(0);
      if (move) {
        fireEvent.wheel(root, { deltaY: move });
        await scroll(root.scrollTop + move);
        expect(root.querySelector(query)?.getBoundingClientRect().top).not.toBe(0);
      }
    }
    const visible = () =>
      Array.from(root.querySelectorAll<HTMLElement>("[data-v4-turn-unit][data-index]")).flatMap(
        (el) => {
          if (el.hasAttribute("data-v4-live-tail")) {
            // 末轮直接跟在历史占位块后面，没有虚拟回合的 translateY。
            const top = parseFloat(history.style.height) - root.scrollTop;
            return top < 600 && top + tailHeight > 0 ? [[el.dataset.turnId, top]] : [];
          }
          const top = virtualStart(el) - root.scrollTop;
          return top < 600 && top + 280 > 0 ? [[el.dataset.turnId, top]] : [];
        },
      );
    const before = visible();
    expect(before.length).toBeGreaterThan(0);
    if (tailHeight > 600) expect(before).toEqual([["turn-29", 600 + distance - tailHeight]]);
    expect(root.dataset.following).toBe(String(action === "回底"));
    view.rerender(display(false));
    await scroll(
      action === "回底" ? Math.min(root.scrollTop, root.scrollHeight - 600) : root.scrollTop,
    );
    if (navigate || action) await frame();
    expect(visible()).toEqual(before);
    if (action) {
      expect(root.dataset.following).toBe(String(action === "回底"));
      view.rerender(display(false, 1));
      await frame();
      expect(root.querySelector('[data-row-id="60"]')?.getBoundingClientRect().top).toBe(56);
    }
  },
);

it.each(["前方测高", "用户滚动", "持续测高", "点击回底", "续接中连点同项", "贴底起步", "上滚打断"])(
  "OW-P128：已挂载问题平滑定位时%s",
  (scenario) => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(940);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
    let queryTop = 340;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset.rowId === "5") {
          const root = this.closest<HTMLElement>("[data-v4-timeline-scroll]")!;
          return new DOMRect(0, queryTop - root.scrollTop, 800, 40);
        }
        return new DOMRect(0, 0, 940, this.hasAttribute("data-v4-turn-unit") ? 280 : 600);
      },
    );
    render(
      createElement(ZCodeIntlProvider, {
        initialLocale: "zh-CN",
        children: createElement(ConversationTimeline, {
          rows: rows.slice(0, 12),
          totalCount: 12,
          sessionKey: "mounted",
          rowContext: {
            workspacePath: "/project",
            theme: "light",
            codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
          },
        }),
      }),
      { wrapper: TooltipProvider },
    );
    const root = screen.getByTestId("v4-timeline");
    const writes: ScrollToOptions[] = [];
    Object.defineProperties(root, {
      scrollHeight: { value: 1200 },
      scrollTo: { value: (options: ScrollToOptions) => writes.push(options) },
    });
    const pinned = scenario === "贴底起步" || scenario === "上滚打断";
    root.scrollTop = pinned ? 600 : 550;
    if (pinned) {
      // 初始布局保护期已经结束，用户从静止贴底处发起跳转。
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
      expect(root.dataset.following).toBe("true");
    }
    fireEvent.click(document.querySelector('button[data-query-row-id="5"]')!);
    expect(writes).toEqual([{ top: 340, behavior: "smooth" }]);
    if (pinned) {
      // 第一帧还在贴底范围内，后续无关的布局滚动不能重新发起已完成的跳转。
      root.scrollTop = 598;
      fireEvent.scroll(root);
      expect(root.dataset.following).toBe("false");
      if (scenario === "上滚打断") {
        // 停止动画后可能还有一次接近底部的滚动通知，方向由真实输入决定。
        fireEvent.wheel(root, { deltaY: -95 });
        root.scrollTop = 587;
        fireEvent.scroll(root);
        fireEvent(root, new Event("scrollend"));
        expect(root.dataset.following).toBe("false");
        fireEvent.wheel(root, { deltaY: 95 });
        root.scrollTop = 600;
        fireEvent.scroll(root);
        expect(root.dataset.following).toBe("true");
        return;
      }
      root.scrollTop = queryTop;
      fireEvent.scroll(root);
      fireEvent(root, new Event("scrollend"));
      queryTop += 600;
      fireEvent(root, new Event("scrollend"));
      expect(writes).toHaveLength(1);
      return;
    }
    // jsdom 没有滚动动画。模拟前方回合实测后问题上移，原动画停在中途。
    root.scrollTop = 420;
    queryTop = 280;
    if (scenario === "点击回底") {
      fireEvent.click(screen.getByTestId("v4-timeline-bottom"));
      root.scrollTop = 570;
      fireEvent(root, new Event("scrollend"));
      expect(root.scrollTop).toBeGreaterThanOrEqual(root.scrollHeight - root.clientHeight);
      expect(root.dataset.following).toBe("true");
      return;
    }
    const interrupt = scenario === "用户滚动";
    if (interrupt) fireEvent.wheel(root, { deltaY: 120 });
    writes.length = 0;
    fireEvent(root, new Event("scrollend"));
    expect(writes).toEqual(interrupt ? [] : [{ top: 280, behavior: "smooth" }]);
    writes.length = 0;
    if (scenario === "续接中连点同项") {
      root.scrollTop = 380;
      fireEvent.click(document.querySelector('button[data-query-row-id="5"]')!);
      expect(writes).toEqual([]);
      queryTop = 240;
      fireEvent(root, new Event("scrollend"));
      expect(writes).toEqual([{ top: 240, behavior: "smooth" }]);
      return;
    }
    if (scenario === "持续测高") {
      // OW-P128：前插和测高可能先后报告同一位置的 scrollend。续接尚未移动，
      // 不能因此清掉目标，也不能多发一次滚动或消耗后续测高的校正次数。
      fireEvent(root, new Event("scrollend"));
      expect(writes).toEqual([]);
      root.scrollTop = 360;
      for (const top of [260, 240, 220, 200]) {
        queryTop = top;
        fireEvent(root, new Event("scrollend"));
      }
      expect(writes).toEqual([{ top: 260, behavior: "smooth" }]);
      return;
    }
    root.scrollTop = queryTop;
    fireEvent(root, new Event("scrollend"));
    queryTop = 200;
    fireEvent(root, new Event("scrollend"));
    expect(writes).toEqual([]);
  },
);

// OW-P129：每次重订阅都可能从相同的日志代次、目录版本和末 60 行开始。
function mountDirectory(
  onLoadAllOlder: () => Promise<ConversationTurnNavigatorHydrationResult>,
  loading = false,
) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(940);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
  const display = (
    sessionKey: string,
    { workspaceIdentity = "ws-a", short = false, loadingOlder = false } = {},
  ) =>
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ConversationTimeline, {
        sessionKey,
        rows: short ? rows.slice(0, 6) : rows.slice(-60),
        totalCount: short ? 6 : rows.length,
        canLoadOlder: !short,
        loadingOlder,
        onLoadAllOlder,
        turnNavigatorDirectoryRevision: 1,
        rowContext: {
          workspacePath: "/shared",
          workspaceIdentity,
          logEpoch: "epoch-" + sessionKey,
          theme: "light" as const,
          codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
        },
      }),
    });
  const view = render(display("A", { loadingOlder: loading }), { wrapper: TooltipProvider });
  return (...args: Parameters<typeof display>) => view.rerender(display(...args));
}

it.each([
  { label: "同工作区的短会话", session: "B", workspaceIdentity: "ws-a" },
  { label: "另一工作区的同编号短会话", session: "A", workspaceIdentity: "ws-b" },
])("OW-P129：切到$label再返回，重新补齐目录", async ({ session, workspaceIdentity }) => {
  const load = vi.fn(async () => ({ status: "hydrated" as const, logEpoch: "epoch-A" }));
  const show = mountDirectory(load);
  await act(async () => {});
  show("A", { workspaceIdentity: "  ws-a  " });
  expect(load).toHaveBeenCalledTimes(1);
  show(session, { workspaceIdentity, short: true });
  expect(load).toHaveBeenCalledTimes(1);
  show("A");
  await act(async () => {});
  expect(load).toHaveBeenCalledTimes(2);
});

it("OW-P129：上次订阅的补页晚到时不能封住当前目录", async () => {
  const replies: Array<(r: ConversationTurnNavigatorHydrationResult) => void> = [];
  const load = vi.fn(
    () => new Promise<ConversationTurnNavigatorHydrationResult>((r) => replies.push(r)),
  );
  const show = mountDirectory(load);
  show("B", { short: true });
  show("A");
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => {
    replies[1]!({ status: "stale", logEpoch: "epoch-A" });
    await Promise.resolve();
    replies[0]!({ status: "hydrated", logEpoch: "epoch-A" });
  });
  show("A");
  expect(load).toHaveBeenCalledTimes(3);
});

it("OW-P129：加载时不重拉，旧重试不能提前触发新订阅的两次重试", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const load = vi.fn(async () => ({ status: "retryable-failure" as const, logEpoch: "epoch-A" }));
  const show = mountDirectory(load, true);
  const advance = async (ms: number, calls: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    expect(load).toHaveBeenCalledTimes(calls);
  };
  expect(load).not.toHaveBeenCalled();
  show("A");
  await advance(200, 1);
  show("B", { short: true });
  show("A");
  await advance(0, 2);
  show("A", { loadingOlder: true });
  show("A");
  await advance(249, 2);
  await advance(1, 3);
  await advance(999, 3);
  await advance(1, 4);
  await advance(5_000, 4);
});

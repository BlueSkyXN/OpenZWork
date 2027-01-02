// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import {
  clearChatSessionScrollMemoryForTest,
  saveChatSessionScrollMemoryState,
} from "@/lib/chatSessionScrollMemory.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";
import { useConversationTimelineFind } from "@/v4/useConversationTimelineFind.js";

function turn(
  turnId: string,
  start: number,
  detail: string,
  conclusion = "结论 " + turnId,
): ConversationRow[] {
  const base = { turnId, createdAt: start, createdAtSeq: start };
  return [
    {
      ...base,
      rowId: start,
      kind: "turnHeader",
      origin: "userInput",
      executionKind: "agent",
      state: "completedSuccess",
      startedAt: start,
      endedAt: start + 1,
    },
    { ...base, rowId: start + 1, kind: "userInput", origin: "realUser", text: "检查 " + turnId },
    { ...base, rowId: start + 2, kind: "assistantText", state: "complete", text: detail },
    { ...base, rowId: start + 3, kind: "assistantText", state: "complete", text: conclusion },
  ];
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("OW-P123：查找只临时呈现当前命中的工作过程，保留手动展开状态", async () => {
  // jsdom 没有布局，给虚拟列表一个可用视口。实际居中和高亮另用浏览器核对。
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  // 浏览器的计算样式会随开合更新。jsdom 中补上退出动画信号，未结束的动画仍占高度。
  const getStyle = window.getComputedStyle.bind(window);
  vi.spyOn(globalThis, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = getStyle(element, pseudo);
    if (element.matches('[data-slot="collapsible-content"]')) {
      Object.defineProperties(style, {
        display: { get: () => (element.hasAttribute("hidden") ? "none" : "block") },
        animationName: {
          get: () => (element.getAttribute("data-state") === "closed" ? "collapsible-up" : "none"),
        },
      });
    }
    return style;
  });
  const rows = [...turn("first", 5, "验证未过"), ...turn("second", 9, "验证通过", "通过后的结论")];
  const context = {
    workspacePath: "/project",
    theme: "light" as const,
    codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
  };
  const display = (query: string, activeIndex = 0, navigationRequestId = 0, windowRows = rows) =>
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ConversationTimeline, {
        rows: windowRows,
        totalCount: windowRows.length,
        sessionKey: "search",
        rowContext: context,
        conversationFindQuery: query,
        conversationFindActiveIndex: activeIndex,
        conversationFindNavigationRequestId: navigationRequestId,
      }),
    });
  const view = render(display(""), { wrapper: TooltipProvider });
  screen.getByTestId("v4-timeline").scrollTo = vi.fn();
  const first = screen.getByTestId("chat-assistant-history-trigger-first");
  const second = screen.getByTestId("chat-assistant-history-trigger-second");
  const states = () => [first, second].map((button) => button.getAttribute("aria-expanded"));
  expect(states()).toEqual(["false", "false"]);

  // OW-P123：索引可找到工作过程内的回复，命中计数本身不能证明正文已经挂载。
  view.rerender(display("验证"));
  expect(await screen.findByText("验证未过")).toBeTruthy();
  expect(states()).toEqual(["true", "false"]);
  view.rerender(display("验证", 1));
  expect(await screen.findByText("验证通过")).toBeTruthy();
  expect(states()).toEqual(["false", "true"]);
  view.rerender(display("结论"));
  expect(states()).toEqual(["false", "false"]);

  // OW-P123：同轮两次命中。定位末段时，上一个临时展开的长段不能继续占据退出动画的高度。
  view.rerender(display("通过"));
  const temporary = screen.getByText("验证通过");
  expect(states()).toEqual(["false", "true"]);
  view.rerender(display("通过", 1));
  expect(temporary.isConnected).toBe(false);
  expect(screen.getByText("通过后的结论")).toBeTruthy();
  expect(states()).toEqual(["false", "false"]);

  fireEvent.click(first);
  view.rerender(display("验证通过"));
  expect(states()).toEqual(["true", "true"]);
  fireEvent.click(second);
  expect(states()).toEqual(["true", "false"]);
  // OW-P123：前插一轮无关历史后，原第 11 行仍是同一次定位，只有再次导航才重新显示。
  const loaded = [...turn("older", 1, "早期记录"), ...rows];
  view.rerender(display("验证通过", 0, 0, loaded));
  expect(screen.getByTestId("chat-assistant-history-trigger-second")).toBe(second);
  expect(states()).toEqual(["true", "false"]);
  view.rerender(display("验证通过", 0, 1, loaded));
  expect(states()).toEqual(["true", "true"]);
  view.rerender(display("", -1, 1, loaded));
  expect(states()).toEqual(["true", "false"]);

  // OW-P123：让原尾轮进入虚拟历史，验证组件重挂载后仍遵守同一次查找中的收起操作。
  view.rerender(display("验证通过", 0, 1, loaded));
  fireEvent.click(second);
  const history = [...loaded, ...turn("later", 13, "另一件事")];
  view.rerender(display("验证通过", 0, 1, history));
  const remounted = screen.getByTestId("chat-assistant-history-trigger-second");
  expect(remounted).not.toBe(second);
  expect(remounted.getAttribute("aria-expanded")).toBe("false");
  view.rerender(display("验证通过", 0, 2, history));
  expect(remounted.getAttribute("aria-expanded")).toBe("true");
});

it("OW-P123：前页插入同词命中时，原回复保持收起且不滚向旧序号指向的行", () => {
  const recent = turn("current", 89, "复核结果");
  const older = turn("older", 9, "早期复核");
  const report = vi.fn();
  const scrollToUnit = vi.fn();
  const query = (rows: ConversationRow[], index: number, navigation = 0) => ({
    rows,
    renderUnits: { history: buildConversationTurnRenderUnits(rows), tail: [] },
    rootRef: { current: null },
    sessionKey: "search",
    workspaceKey: "/project",
    mountedRowsKey: String(rows.length),
    canLoadOlder: false,
    loadingOlder: false,
    conversationFindQuery: "复核",
    conversationFindActiveIndex: index,
    conversationFindNavigationRequestId: navigation,
    onConversationFindMatchStateChange: report,
    scrollToUnit,
    isMountedLayoutMeasured: () => true,
  });
  const { result, rerender } = renderHook(useConversationTimelineFind, {
    initialProps: query(recent, 0),
  });
  expect(result.current?.rowId).toBe(91);
  act(() => result.current!.dismiss());
  scrollToUnit.mockClear();
  const loaded = [...older, ...recent];
  rerender(query(loaded, 0));
  expect(report).toHaveBeenLastCalledWith({ matchCount: 2, activeIndex: 1 });
  expect(scrollToUnit).not.toHaveBeenCalledWith(0);
  expect(result.current).toBeUndefined();
  rerender(query(loaded, 1));
  expect(result.current).toBeUndefined();
  rerender(query(loaded, 0, 1));
  expect(result.current?.rowId).toBe(11);
});

it("OW-P125：相同查找词、行号和游标在不同会话中分别补页和定位", () => {
  const scrollToUnit = vi.fn();
  const loadA = vi.fn();
  const loadB = vi.fn();
  const view = (sessionKey: string, onLoadOlder: () => void, detail = "复核") => {
    const rows = turn(sessionKey, 61, detail);
    return {
      workspaceKey: "/project",
      sessionKey,
      rows,
      renderUnits: { history: buildConversationTurnRenderUnits(rows), tail: [] },
      rootRef: { current: null },
      mountedRowsKey: "tail",
      canLoadOlder: true,
      loadingOlder: false,
      onLoadOlder,
      conversationFindQuery: "复核",
      conversationFindActiveIndex: 0,
      conversationFindNavigationRequestId: 0,
      scrollToUnit,
      isMountedLayoutMeasured: () => true,
    };
  };
  const { result, rerender } = renderHook(useConversationTimelineFind, {
    initialProps: view("A", loadA),
  });
  act(() => result.current!.dismiss());
  rerender({ ...view("A", loadA), loadingOlder: true });
  expect(result.current).toBeUndefined();
  expect(loadA).toHaveBeenCalledTimes(1);
  expect(scrollToUnit).toHaveBeenCalledTimes(1);

  rerender(view("B", loadB));
  expect(result.current?.rowId).toBe(63);
  expect(loadB).toHaveBeenCalledTimes(1);
  expect(scrollToUnit).toHaveBeenCalledTimes(2);
  rerender(view("B", loadB));
  expect(loadB).toHaveBeenCalledTimes(1);
  expect(scrollToUnit).toHaveBeenCalledTimes(2);

  // 即使中途的会话没有可定位的行，切回后也不能沿用离开前的定位记录。
  rerender(view("C", vi.fn(), "无关"));
  const sameWindow = view("B", loadB);
  rerender(sameWindow);
  expect(scrollToUnit).toHaveBeenCalledTimes(3);
  rerender({ ...sameWindow, workspaceKey: "/other" });
  expect(loadB).toHaveBeenCalledTimes(3);
  expect(scrollToUnit).toHaveBeenCalledTimes(4);
});

it("OW-P125：查找解除跟随后，短正文没有回底按钮，内容增减时按实际溢出更新", () => {
  const context = {
    workspacePath: "/project",
    theme: "light" as const,
    codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
  };
  const display = (query: string, text: string) =>
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ConversationTimeline, {
        sessionKey: "short",
        rows: turn("current", 1, "复核", text),
        totalCount: 4,
        rowContext: context,
        conversationFindQuery: query,
        conversationFindActiveIndex: 0,
      }),
    });
  const view = render(display("", "短答复"), { wrapper: TooltipProvider });
  const root = screen.getByTestId("v4-timeline");
  let height = 600;
  Object.defineProperties(root, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 600 },
  });
  for (const size of [600, 900, 600, 900]) {
    height = size;
    view.rerender(display("复核", size === 600 ? "短答复" : "较长的答复"));
    expect(root.dataset.following).toBe("false");
    expect(screen.queryByTestId("v4-timeline-bottom") !== null).toBe(size > 600);
  }
  fireEvent.click(screen.getByTestId("v4-timeline-bottom"));
  expect(root.dataset.following).toBe("true");
  expect(screen.queryByTestId("v4-timeline-bottom")).toBeNull();
});

it.each([
  ["复核", 1200, false],
  ["无匹配", 350, false],
  ["复核", 1200, true],
] as const)(
  "OW-P125：切回时先收到空窗口，再收到正文，查找 %s 后保留落点 %i 和回底入口（历史测高 %s）",
  (query, expected, withHistory) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      saveChatSessionScrollMemoryState("A", {
        scrollTop: 350,
        scrollHeight: 2000,
        clientHeight: 600,
        wasPinnedToBottom: false,
        updatedAt: Date.now(),
      });
      const context = {
        workspacePath: "/project",
        theme: "light" as const,
        codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
      };
      const display = (rows: ConversationRow[]) =>
        createElement(ZCodeIntlProvider, {
          initialLocale: "zh-CN",
          children: createElement(ConversationTimeline, {
            sessionKey: "A",
            scrollMemoryKey: "A",
            rows,
            totalCount: rows.length,
            rowContext: context,
            conversationFindQuery: query,
            conversationFindActiveIndex: 0,
          }),
        });
      if (withHistory) vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
      const view = render(display([]), { wrapper: TooltipProvider });
      const root = screen.getByTestId("v4-timeline");
      Object.defineProperties(root, {
        scrollHeight: { value: 2000 },
        clientHeight: { value: 600 },
      });
      // jsdom 没有布局。尾轮在内容中距顶部 1200px，随容器滚动改变视口坐标。
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function (this: HTMLElement) {
          return new DOMRect(
            0,
            this.hasAttribute("data-v4-live-tail") ? 1200 - root.scrollTop : 0,
            800,
            this.hasAttribute("data-v4-turn-unit") ? 280 : 600,
          );
        },
      );
      const history = withHistory ? turn("earlier", 57, "已完成") : [];
      view.rerender(display([...history, ...turn("current", 61, "复核")]));
      expect(root.scrollTop).toBe(expected);
      act(() => vi.advanceTimersToNextFrame());
      expect(root.scrollTop).toBe(expected);
      // OW-P125：空窗口只恢复了离底意图，正文到达后还要能操作回底按钮。
      expect(root.dataset.following).toBe("false");
      fireEvent.click(screen.getByTestId("v4-timeline-bottom"));
      expect(root.scrollTop).toBeGreaterThanOrEqual(root.scrollHeight - root.clientHeight);
      expect(root.dataset.following).toBe("true");
      expect(screen.queryByTestId("v4-timeline-bottom")).toBeNull();
    } finally {
      cleanup();
      clearChatSessionScrollMemoryForTest();
      vi.useRealTimers();
    }
  },
);

it.each([
  { measured: true, scrolled: true, relocate: false },
  { measured: false, scrolled: true, relocate: true },
  { measured: true, scrolled: false, relocate: true },
])(
  "OW-P126：补页后同一命中的定位取决于完成状态和后续滚动 $measured/$scrolled",
  ({ measured, scrolled, relocate }) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const root = document.createElement("div");
      const target = document.createElement("div");
      target.dataset.rowId = "91";
      target.textContent = "复核";
      root.append(target);
      const scrollToUnit = vi.fn();
      const userScrollRevisionRef = { current: 0 };
      const recent = turn("recent", 89, "复核");
      const loaded = [...turn("older", 1, "旧页复核"), ...recent];
      const view = (rows: ConversationRow[], navigation = 0) => ({
        workspaceKey: "/project",
        sessionKey: "A",
        rows,
        renderUnits: { history: buildConversationTurnRenderUnits(rows), tail: [] },
        rootRef: { current: root },
        mountedRowsKey: String(rows.length),
        canLoadOlder: false,
        loadingOlder: false,
        conversationFindQuery: "复核",
        conversationFindActiveIndex: navigation ? 1 : 0,
        conversationFindNavigationRequestId: navigation,
        scrollToUnit,
        userScrollRevisionRef,
        isMountedLayoutMeasured: () => rows === loaded || measured,
      });
      const { result, rerender } = renderHook(useConversationTimelineFind, {
        initialProps: view(recent),
      });
      act(() => vi.advanceTimersToNextFrame());
      expect(scrollToUnit).toHaveBeenCalledWith(0);
      scrollToUnit.mockClear();
      if (scrolled) userScrollRevisionRef.current++;
      target.remove();
      rerender(view(loaded));
      act(() => vi.advanceTimersToNextFrame());
      expect(result.current?.rowId).toBe(91);
      expect(result.current?.unitIndex).toBe(1);
      if (relocate) expect(scrollToUnit).toHaveBeenCalledWith(1);
      else expect(scrollToUnit).not.toHaveBeenCalled();
      scrollToUnit.mockClear();
      rerender(view(loaded, 1));
      expect(scrollToUnit).toHaveBeenCalledWith(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

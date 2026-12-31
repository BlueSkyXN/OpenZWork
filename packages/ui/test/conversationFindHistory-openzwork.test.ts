// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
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

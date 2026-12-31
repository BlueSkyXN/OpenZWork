// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";

function turn(turnId: string, start: number, detail: string): ConversationRow[] {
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
    { ...base, rowId: start + 3, kind: "assistantText", state: "complete", text: "结论 " + turnId },
  ];
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("OW-P123：查找只临时呈现当前命中的工作过程，保留手动展开状态", async () => {
  // jsdom 没有布局，给虚拟列表一个可用视口。实际居中和高亮另用浏览器核对。
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  const rows = [...turn("first", 1, "验证未过"), ...turn("second", 5, "验证通过")];
  const context = {
    workspacePath: "/project",
    theme: "light" as const,
    codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
  };
  const display = (query: string, activeIndex = 0, navigationRequestId = 0) =>
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ConversationTimeline, {
        rows,
        totalCount: rows.length,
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

  fireEvent.click(first);
  view.rerender(display("验证通过"));
  expect(states()).toEqual(["true", "true"]);
  fireEvent.click(second);
  expect(states()).toEqual(["true", "false"]);
  view.rerender(display("验证通过", 0, 1));
  expect(states()).toEqual(["true", "true"]);
  view.rerender(display("", -1, 1));
  expect(states()).toEqual(["true", "false"]);
});

// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";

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

it.each(["滚动中", "静止后"])(
  "OW-P127：%s目录补齐历史，离底阅读的回合保持原视口偏移",
  async (phase) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // jsdom 没有布局。实测回合比一屏的估算值短，前插会同时改变旧窗口的测量范围。
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return new DOMRect(0, 0, 940, this.hasAttribute("data-v4-turn-unit") ? 280 : 600);
      },
    );
    const context = {
      workspacePath: "/project",
      theme: "light" as const,
      codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
    };
    const display = (loadingOlder: boolean) =>
      createElement(ZCodeIntlProvider, {
        initialLocale: "zh-CN",
        children: createElement(ConversationTimeline, {
          sessionKey: "reading",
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
      get: () => parseFloat(history.style.height) + 280,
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
    fireEvent.wheel(root, { deltaY: -1400 });
    await scroll(root.scrollTop - 1400);
    // 等虚拟列表结束滚动。静止时挂载的行会同步测高。
    if (phase === "静止后") act(() => vi.runOnlyPendingTimers());
    const visible = () =>
      Array.from(root.querySelectorAll<HTMLElement>("[data-v4-turn-unit][data-index]")).flatMap(
        (el) => {
          const top =
            Number(el.style.transform.match(/translateY\(([-.\d]+)px\)/)?.[1]) - root.scrollTop;
          return top < 600 && top + 280 > 0 ? [[el.dataset.turnId, top]] : [];
        },
      );
    const before = visible();
    expect(before.length).toBeGreaterThan(0);
    expect(root.dataset.following).toBe("false");
    view.rerender(display(false));
    await scroll(root.scrollTop);
    expect(visible()).toEqual(before);
  },
);

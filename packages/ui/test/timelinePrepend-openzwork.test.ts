// @vitest-environment jsdom
import { createElement, createRef } from "react";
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

function virtualStart(turn: HTMLElement) {
  return Number(turn.style.transform.match(/translateY\(([-.\d]+)px\)/)?.[1]);
}

it.each([
  { phase: "滚动中", tailHeight: 280, distance: 1400 },
  { phase: "静止后", tailHeight: 280, distance: 1400 },
  { phase: "阅读末轮长答复时", tailHeight: 1280, distance: 420 },
  { phase: "目录跳转后", tailHeight: 280, distance: 420, navigate: true },
  { phase: "目录跳转后继续滚动时", tailHeight: 280, distance: 420, navigate: true, move: 760 },
])(
  "OW-P127：$phase 目录补齐历史，离底阅读的回合保持原视口偏移",
  async ({ phase, tailHeight, distance, navigate, move }) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    // jsdom 没有布局。实测回合比一屏的估算值短，前插会同时改变旧窗口的测量范围。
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
    const display = (loadingOlder: boolean) =>
      createElement(ZCodeIntlProvider, {
        initialLocale: "zh-CN",
        children: createElement(ConversationTimeline, {
          sessionKey: "reading",
          scrollToQueryActionRef: locate,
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
    expect(root.dataset.following).toBe("false");
    view.rerender(display(false));
    await scroll(root.scrollTop);
    if (navigate) await frame();
    expect(visible()).toEqual(before);
  },
);

// @vitest-environment jsdom
import { createElement, Fragment, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  ConversationMetricsBar,
  MetricsDisplaySettings,
  useConversationMetricsPreferences,
} from "@/conversation-metrics/index.js";
import { conversationMetricsPreferences } from "@/store/conversationMetricsPreferencesStore.js";
import { METRICS_PREFERENCES_STORAGE_KEY } from "@/conversation-metrics/contract.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationTurnGroup } from "@/v4/ConversationTurnGroup.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";

const mocks = vi.hoisted(() => ({ app: vi.fn(), child: vi.fn(), refresh: vi.fn() }));
vi.mock("@/hooks/useAppUsageStats.js", () => ({ useAppUsageStats: mocks.app }));
vi.mock("@/hooks/useSessionSubagents.js", () => ({ useSessionSubagents: mocks.child }));
afterEach(cleanup);
beforeEach(() => {
  localStorage.clear();
  conversationMetricsPreferences.store.getState().reset();
  vi.clearAllMocks();
  mocks.app.mockReturnValue({
    available: false,
    loading: false,
    data: null,
    refresh: mocks.refresh,
  });
  mocks.child.mockReturnValue({
    running: [],
    ended: { total: 0, items: [] },
    loading: false,
    refresh: mocks.refresh,
    usageSummary: { totalCount: 0, knownCount: 0 },
  });
});
function snapshot(sessionId = "a"): ConversationSnapshot {
  return {
    sessionId,
    epoch: "epoch",
    rows: {
      window: [
        {
          kind: "turnHeader",
          turnId: "turn-a",
          state: "completedSuccess",
          activeMs: 42000,
          startedAt: 1000,
          endedAt: 43000,
          metrics: {
            requestCount: 2,
            failureCount: 0,
            unknownUsageCount: 0,
            usage: { inputTokens: 62500, outputTokens: 2100, cacheReadTokens: 56250 },
            latest: {
              status: "completed",
              outputTokens: 172,
              durationMs: 3400,
              timeToFirstContentMs: 1400,
              timeToFirstTextMs: 1600,
            },
          },
          toolCallCount: 3,
          toolErrorCount: 1,
        },
      ],
    },
    usage: {
      cumulative: {
        inputTokens: 100000,
        outputTokens: 2000,
        cacheReadTokens: 60000,
        cacheWriteTokens: 0,
      },
    },
  } as unknown as ConversationSnapshot;
}
function withIntl(...children: ReactNode[]) {
  return createElement(ZCodeIntlProvider, {
    initialLocale: "en-US",
    children: createElement(Fragment, null, ...children),
  });
}
function ui(value: ConversationSnapshot) {
  return withIntl(
    createElement(ConversationMetricsBar, {
      snapshot: value,
      workspacePath: "/project",
      workspaceIdentity: "ssh:a/project",
      remoteSessionId: "remote-a",
    }),
  );
}
function ConnectedMetrics() {
  const preferences = useConversationMetricsPreferences();
  return preferences.enabled && preferences.visibleFields.length > 0
    ? createElement(ConversationMetricsBar, {
        snapshot: snapshot(),
        workspacePath: "/project",
        displayPreferences: preferences,
      })
    : null;
}
describe("原生指标交互", () => {
  it.each([0, 1])("取消时只有用户输入，历史本轮统计显示 %i 次实际请求", (count) => {
    const row = { turnId: "cancelled", createdAt: 1000, createdAtSeq: 1 };
    const [unit] = buildConversationTurnRenderUnits([
      {
        ...row,
        rowId: 1,
        kind: "turnHeader",
        origin: "userInput",
        executionKind: "agent",
        state: "completedInterrupted",
        startedAt: 1000,
        activeMs: 100,
        metrics: { requestCount: count, failureCount: count, unknownUsageCount: count },
      },
      { ...row, rowId: 2, kind: "userInput", origin: "realUser", text: "cancel" },
    ]);
    render(
      withIntl(
        createElement(ConversationTurnGroup, {
          unit: unit!,
          context: {
            workspacePath: "/project",
            theme: "light",
            codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
          },
        }),
      ),
      { wrapper: TooltipProvider },
    );
    fireEvent.click(screen.getByRole("button", { name: "Turn statistics" }));
    const details = within(screen.getByTestId("conversation-metrics-details"));
    for (const field of ["Requests", "Failed attempts"]) {
      expect(details.getByText(field).nextElementSibling?.textContent).toBe(String(count));
    }
  });

  it("累计不完整显示已知下界；完全未知与明确的零值分开", () => {
    const value = snapshot();
    value.usage.cumulativeIncompleteFields = ["inputTokens", "outputTokens"];
    const view = render(ui(value));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByTestId("conversation-metrics-session-total").textContent).toBe("≥102K");
    value.usage.cumulative = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    view.rerender(ui({ ...value }));
    expect(screen.getByTestId("conversation-metrics-session-total").textContent).toBe("—");
    view.rerender(ui({ ...value, usage: { ...value.usage, cumulativeIncompleteFields: [] } }));
    expect(screen.getByTestId("conversation-metrics-session-total").textContent).toBe("0");
  });

  it("设置与主栏即时同步，预览不查询，全部取消或外部关闭后隐藏", () => {
    render(withIntl(createElement(MetricsDisplaySettings), createElement(ConnectedMetrics)));
    expect(mocks.app).not.toHaveBeenCalled();
    expect(mocks.child).not.toHaveBeenCalled();
    for (const id of ["statusDuration", "firstText", "cache"]) {
      fireEvent.click(screen.getByTestId(`metrics-display-field-${id}`));
    }
    const bar = within(screen.getByTestId("conversation-metrics-bar"));
    expect(bar.getByTestId("metrics-value-speed").textContent).toBe("86 tok/s");
    expect(bar.queryByTestId("metrics-value-statusDuration")).toBeNull();
    expect(
      JSON.parse(localStorage.getItem(METRICS_PREFERENCES_STORAGE_KEY)!).visibleFields,
    ).toEqual(["speed", "turnTokens"]);
    fireEvent.click(bar.getByRole("button", { name: "More" }));
    expect(bar.getByText("Cache")).toBeTruthy();
    const calls = mocks.child.mock.calls.length;
    act(() => {
      localStorage.setItem(
        METRICS_PREFERENCES_STORAGE_KEY,
        JSON.stringify({ version: 1, enabled: false, visibleFields: ["speed", "turnTokens"] }),
      );
      window.dispatchEvent(new StorageEvent("storage", { key: METRICS_PREFERENCES_STORAGE_KEY }));
    });
    expect(screen.queryByTestId("conversation-metrics-bar")).toBeNull();
    expect(screen.queryByTestId("conversation-metrics-expanded")).toBeNull();
    expect(mocks.child.mock.calls.length).toBe(calls);
    fireEvent.click(screen.getByTestId("metrics-display-enabled"));
    for (const id of ["speed", "turnTokens"])
      fireEvent.click(screen.getByTestId(`metrics-display-field-${id}`));
    expect(screen.queryByTestId("conversation-metrics-bar")).toBeNull();
    expect(screen.getByText("Choose metrics to display")).toBeTruthy();
    fireEvent.click(screen.getByTestId("metrics-display-reset"));
    expect(screen.getByTestId("conversation-metrics-bar")).toBeTruthy();
  });

  it("默认不查询，展开只读明细并保留关闭偏好", () => {
    render(ui(snapshot()));
    expect(screen.getByTestId("metrics-value-speed").textContent).toBe("86 tok/s");
    expect(mocks.app).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByTestId("conversation-metrics-details")).toBeTruthy();
    expect(mocks.child).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "a",
        workspaceIdentity: "ssh:a/project",
        remoteSessionId: "remote-a",
      }),
    );
    expect(screen.queryByText("Local today")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Less" }));
    expect(screen.queryByTestId("conversation-metrics-details")).toBeNull();
    expect(localStorage.getItem("openzwork.conversation-metrics.v1.expanded")).toBe("false");
  });
  it("切换会话使用新 snapshot，旧数据不累计", () => {
    const view = render(ui(snapshot()));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const next = snapshot("b");
    next.rows.window = [
      { ...next.rows.window[0]!, metrics: undefined } as (typeof next.rows.window)[number],
    ];
    view.rerender(ui(next));
    expect(screen.getByTestId("conversation-metrics-bar").getAttribute("data-session-id")).toBe(
      "b",
    );
    expect(screen.queryByText("86 tok/s")).toBeNull();
    expect(mocks.child).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "b" }));
  });
});

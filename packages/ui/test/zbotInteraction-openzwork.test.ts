// @vitest-environment jsdom
// OZ-F015：在 Zbot 里就地处理原会话的审批和提问（docs/specs/zbot-openzwork.md「待本人处理」，验收 ZB-05）。
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ZbotInteraction } from "@/zbot-openzwork/ZbotInteraction.js";

const host = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  // 与真实投影 store 一样，每次变化给出新的状态对象。
  let state: { snapshot: unknown } = { snapshot: null };
  const store = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
  };
  return {
    setSnapshot: (snapshot: unknown) => {
      state = { snapshot };
      listeners.forEach((listener) => listener());
    },
    acquire: vi.fn((sessionId: string) => ({ sessionId, store, release: host.release })),
    release: vi.fn(),
    scopes: [] as unknown[],
    dialogs: vi.fn(),
    conversation: { layer: { acquire: (sessionId: string) => host.acquire(sessionId) } },
  };
});

vi.mock("@/v4/V4ConversationContext.js", () => ({
  V4PaneConversationProvider: (props: { scope: unknown; children: ReactNode }) => {
    host.scopes.push(props.scope);
    return props.children;
  },
  // 真实的 layer 来自连接租约，引用稳定；替身也保持同一个对象，否则 effect 会反复重取。
  useV4Conversation: () => host.conversation,
}));
vi.mock("@/v4/V4InteractionDialogs.js", () => ({
  V4InteractionDialogs: (props: {
    sessionId: string;
    snapshot: { pendingInteractions: unknown[] };
  }) => {
    host.dialogs(props);
    return createElement("div", { "data-testid": "original-cards" }, props.sessionId);
  },
}));
vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useBaseWorkspaceServices: () => ({ projectService: undefined }),
}));
vi.mock("@/hooks/useServices.js", () => ({ useComposerClientNamespace: () => "desktop" }));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  host.setSnapshot(null);
  host.scopes.length = 0;
});

const session = {
  sourceServerId: "local",
  workspacePath: "/work/app",
  workspaceIdentity: "id-app",
  sessionId: "task-1",
};

const permission = { interactionId: "p1", payload: { kind: "permission" } };

it("为原会话挂分屏数据面并取租约；有待处理时显示原会话的交互卡片，处理完通知面板，卸载时释放", () => {
  const onSettled = vi.fn();
  const view = render(createElement(ZbotInteraction, { session, onSettled }));
  expect(host.scopes).toContainEqual({ workspacePath: "/work/app", workspaceIdentity: "id-app" });
  expect(host.acquire).toHaveBeenCalledWith("task-1");
  expect(screen.getByText("zbot.interaction.loading")).toBeTruthy();

  act(() => {
    host.setSnapshot({ sessionId: "task-1", pendingInteractions: [permission] });
  });
  expect(screen.getByTestId("original-cards").textContent).toBe("task-1");
  expect(onSettled).not.toHaveBeenCalled();
  expect(host.dialogs).toHaveBeenLastCalledWith(
    expect.objectContaining({ sessionId: "task-1", workspacePath: "/work/app" }),
  );

  act(() => {
    host.setSnapshot({ sessionId: "task-1", pendingInteractions: [] });
  });
  expect(screen.getByTestId("zbot-interaction-done")).toBeTruthy();
  expect(onSettled).toHaveBeenCalledTimes(1);
  // 之后的快照仍为空时不重复通知。
  act(() => {
    host.setSnapshot({ sessionId: "task-1", pendingInteractions: [] });
  });
  expect(onSettled).toHaveBeenCalledTimes(1);

  view.unmount();
  expect(host.release).toHaveBeenCalledTimes(1);
});

it("别的会话的快照不当作这条会话的待处理", () => {
  render(createElement(ZbotInteraction, { session }));
  act(() => {
    host.setSnapshot({ sessionId: "other", pendingInteractions: [permission] });
  });
  expect(screen.queryByTestId("original-cards")).toBeNull();
  expect(screen.getByText("zbot.interaction.loading")).toBeTruthy();
});

it("只剩工作区 Hook 信任时提示到原会话处理，不显示空白卡片区", () => {
  render(createElement(ZbotInteraction, { session }));
  act(() => {
    host.setSnapshot({
      sessionId: "task-1",
      pendingInteractions: [{ interactionId: "h1", payload: { kind: "workspaceHookReview" } }],
    });
  });
  expect(screen.queryByTestId("original-cards")).toBeNull();
  expect(screen.getByTestId("zbot-interaction-elsewhere")).toBeTruthy();
});

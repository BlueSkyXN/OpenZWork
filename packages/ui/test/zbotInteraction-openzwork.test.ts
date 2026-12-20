// @vitest-environment jsdom
// OZ-F015：在 Zbot 里就地处理原会话的审批和提问（docs/specs/zbot-openzwork.md「待本人处理」，验收 ZB-05）。
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkspaceHookReviewStore } from "@/store/workspaceHookReviewStore.js";
import { ZbotInteraction } from "@/zbot-openzwork/ZbotInteraction.js";

const host = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  // 与真实投影 store 一样，每次变化给出新的状态对象。
  let state: { snapshot: unknown; status?: string } = { snapshot: null };
  const store = {
    recoverFromStaleAuthority: vi.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
  };
  return {
    setSnapshot: (snapshot: unknown, status = "ready") => {
      state = { snapshot, status };
      listeners.forEach((listener) => listener());
    },
    acquire: vi.fn((sessionId: string) => ({ sessionId, store, release: host.release })),
    release: vi.fn(),
    recover: store.recoverFromStaleAuthority,
    scopes: [] as unknown[],
    local: vi.fn(),
    dialogs: vi.fn(),
    sendCommand: vi.fn(async () => ({
      commandId: "cmd-1",
      status: "accepted" as const,
      seq: 1,
    })),
    conversation: {
      remoteSessionId: "paired",
      layer: { acquire: (sessionId: string) => host.acquire(sessionId) },
      sendCommand: (envelope: unknown) => host.sendCommand(envelope),
    },
  };
});

vi.mock("@/v4/V4ConversationContext.js", () => ({
  V4PaneConversationProvider: (props: {
    scope: unknown;
    children: ReactNode;
    forceUnscoped?: boolean;
  }) => {
    host.local(props.forceUnscoped);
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
    expect.objectContaining({
      sessionId: "task-1",
      workspacePath: "/work/app",
      auxiliarySurface: true,
    }),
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

it("ZB-05 只在手机 Plan 接纳后仍需清场时按当前租约恢复", () => {
  vi.useFakeTimers();
  try {
    const view = render(createElement(ZbotInteraction, { session }));
    act(() =>
      host.setSnapshot({ sessionId: session.sessionId, pendingInteractions: [permission] }),
    );
    const latest = () => host.dialogs.mock.calls.at(-1)![0];
    expect(latest().onPlanInteractionAccepted).toBeUndefined();
    view.rerender(createElement(ZbotInteraction, { session, isWebRemoteControl: true }));
    expect(latest().remoteSessionId).toBe("paired");
    latest().onPlanInteractionAccepted("p1");
    latest().onPlanInteractionAccepted("p1");
    act(() => vi.advanceTimersByTime(500));
    expect(host.recover).toHaveBeenCalledTimes(1);
    latest().onPlanInteractionAccepted("p1");
    act(() => host.setSnapshot({ sessionId: session.sessionId, pendingInteractions: [] }));
    act(() => vi.advanceTimersByTime(500));
    expect(host.recover).toHaveBeenCalledTimes(1);
    act(() =>
      host.setSnapshot({ sessionId: session.sessionId, pendingInteractions: [permission] }),
    );
    latest().onPlanInteractionAccepted("p1");
    view.unmount();
    act(() => vi.advanceTimersByTime(500));
    expect(host.recover).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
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

it("ZB-05 辅助交互面与主 SessionPane 共用同一会话时，挂载和卸载不覆盖也不清除 Hook 审核通道绑定", async () => {
  const { V4InteractionDialogs: RealV4InteractionDialogs } = await vi.importActual<
    typeof import("@/v4/V4InteractionDialogs.js")
  >("@/v4/V4InteractionDialogs.js");
  useWorkspaceHookReviewStore.setState({ bindings: {}, commandBindings: {} });
  const primarySend = vi.fn(async () => ({
    commandId: "cmd-primary",
    status: "accepted" as const,
    seq: 1,
  }));
  const auxSend = vi.fn(async () => ({
    commandId: "cmd-aux",
    status: "accepted" as const,
    seq: 2,
  }));
  const hookReview = {
    interactionId: "hook-1",
    kind: "workspaceHookReview" as const,
    anchorRowId: null,
    payload: {
      kind: "workspaceHookReview" as const,
      interactionId: "hook-1",
      reviewFlowId: "flow-1",
      generation: 1,
      workspacePath: "/work/app",
      workspaceIdentity: "id-app",
      bundleDigest: "digest-1",
      createdAt: 1,
      items: [],
    },
  };
  const primarySnapshot = {
    sessionId: "task-1",
    seq: 1,
    logEpoch: "e1",
    rows: { window: [] },
    control: { activeWorks: [] },
    queue: { items: [] },
    pendingCommands: [],
    pendingInteractions: [hookReview],
  } as never;
  const resolveRecentScope = vi.fn(async () => ({
    clientNamespace: "desktop",
    hostId: "local",
    projectId: null,
    workspaceIdentity: "id-app",
  }));

  // 1. 先挂载主 SessionPane 的 V4InteractionDialogs，注册主命令与审核绑定。
  host.conversation = {
    ...host.conversation,
    sendCommand: primarySend,
  };
  const primaryView = render(
    createElement(RealV4InteractionDialogs, {
      sessionId: "task-1",
      workspacePath: "/work/app",
      workspaceIdentity: "id-app",
      snapshot: primarySnapshot,
      resolveRecentScope,
    }),
  );
  expect(useWorkspaceHookReviewStore.getState().commandBindings["task-1"]?.sendCommand).toBe(
    primarySend,
  );
  expect(useWorkspaceHookReviewStore.getState().bindings["task-1"]?.sendCommand).toBe(primarySend);

  // 2. Zbot 辅助面以不同的 sendCommand 挂载同一会话再卸载，主绑定须始终保持不变。
  host.conversation = {
    ...host.conversation,
    sendCommand: auxSend,
  };
  const auxView = render(
    createElement(RealV4InteractionDialogs, {
      sessionId: "task-1",
      workspacePath: "/work/app",
      workspaceIdentity: "id-app",
      snapshot: { ...primarySnapshot, pendingInteractions: [] } as never,
      resolveRecentScope,
      auxiliarySurface: true,
    }),
  );
  expect(useWorkspaceHookReviewStore.getState().commandBindings["task-1"]?.sendCommand).toBe(
    primarySend,
  );
  expect(useWorkspaceHookReviewStore.getState().bindings["task-1"]?.sendCommand).toBe(primarySend);

  auxView.unmount();
  expect(useWorkspaceHookReviewStore.getState().commandBindings["task-1"]?.sendCommand).toBe(
    primarySend,
  );
  expect(useWorkspaceHookReviewStore.getState().bindings["task-1"]?.sendCommand).toBe(primarySend);

  primaryView.unmount();
  expect(useWorkspaceHookReviewStore.getState().commandBindings["task-1"]).toBeUndefined();
});

it.each(["error", "closed"])("订阅状态为 %s 时显示不可用，不把断连误作审批完成", (status) => {
  const onSettled = vi.fn();
  render(createElement(ZbotInteraction, { session, onSettled }));
  act(() => host.setSnapshot(null, status));
  expect(screen.getByText("zbot.interaction.unavailable")).toBeTruthy();
  expect(onSettled).not.toHaveBeenCalled();
});

it("本机待办与同路径的远程标签页隔离", () => {
  render(
    createElement(ZbotInteraction, {
      session: { sourceServerId: "local", workspacePath: "/work/app", sessionId: "task-1" },
      onSettled: vi.fn(),
    }),
  );
  expect(host.local).toHaveBeenCalledWith(true);
});

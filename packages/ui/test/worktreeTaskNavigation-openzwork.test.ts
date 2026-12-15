// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { buildServerRemoteWorkspaceIdentity } from "@zcode/shared";
import { useWorkspaceTaskNavigation } from "@/app-shell/useWorkspaceTaskNavigation.js";
import { toast } from "@/components/ui/toast.js";
import { createTabStore } from "@/store/tabStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import {
  onTaskNavigationCommitted,
  requestTaskNavigation,
} from "@/store/zcodeSessionStoreNavigation.js";

vi.mock("@/hooks/useWorkspaceServices.js", () => ({ useBaseWorkspaceServices: () => ({}) }));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("@/store/TabStoreProvider.js", () => ({ useTabStoreApi: () => tabs }));

const tabs = createTabStore(null);
afterEach(() => {
  cleanup();
  tabs.setState(tabs.getInitialState(), true);
  useZCodeSessionStore.setState(useZCodeSessionStore.getInitialState(), true);
  vi.clearAllMocks();
});

it("工作树设置按设备选择同路径任务，未连接的目标保留设置页，不重复提交导航", () => {
  const workspacePath = "/project";
  const identity = (serverId: string) =>
    buildServerRemoteWorkspaceIdentity({ serverId, workspacePath });
  const workspaceIdentity = identity("host-a");
  const remote = tabs.getState().addTab(workspacePath, { workspaceIdentity, remoteSessionId: "a" });
  const local = tabs.getState().addTab(workspacePath);
  tabs.getState().openSettingsTab();
  const settings = tabs.getState().activeTabId;
  const committed = vi.fn();
  const subscription = onTaskNavigationCommitted(committed);
  try {
    renderHook(() =>
      useWorkspaceTaskNavigation({
        intl: { formatMessage: ({ id }) => id },
        workspaceAbsPath: workspacePath,
        activateTabByPath: tabs.getState().activateTabByPath,
      }),
    );
    act(() =>
      requestTaskNavigation({ workspacePath, workspaceIdentity: identity("host-b"), taskId: "b" }),
    );
    expect(tabs.getState().activeTabId).toBe(settings);
    expect(toast).toHaveBeenCalledWith("automations.runs.openSessionFailed");
    expect(committed).not.toHaveBeenCalled();
    act(() => requestTaskNavigation({ workspacePath, workspaceIdentity, taskId: "remote" }));
    expect(tabs.getState().activeTabId).toBe(remote);
    expect(committed).toHaveBeenCalledTimes(1);
    tabs.getState().openSettingsTab();
    act(() => requestTaskNavigation({ workspacePath, taskId: "local" }));
    expect(tabs.getState().activeTabId).toBe(local);
    expect(committed).toHaveBeenCalledTimes(2);
    const state = useZCodeSessionStore.getState();
    expect(state.getWorkspaceState(workspacePath, workspaceIdentity).activeTaskId).toBe("remote");
    expect(state.getWorkspaceState(workspacePath).activeTaskId).toBe("local");
  } finally {
    subscription.dispose();
  }
});

// @vitest-environment jsdom
// OZ-F015：设置 → Zbot 的启用开关（docs/specs/zbot-openzwork.md「使用」「界面」，验收 ZB-01）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { IZbotService, ZbotOverview } from "@zcode/services";
import { toast } from "@/components/ui/toast.js";
import { RootWorkspaceContent } from "@/root/RootWorkspaceContent.js";
import { ZbotSettingsSection } from "@/zbot-openzwork/index.js";

const host = vi.hoisted(() => ({
  service: undefined as Partial<IZbotService> | undefined,
  remote: undefined as Partial<IZbotService> | undefined,
}));

vi.mock("@/hooks/useServices.js", () => ({
  useServices: () => ({}),
  ServiceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/App.js", () => ({ App: () => null }));
vi.mock("@/ErrorBoundary.js", () => ({
  ScopedErrorBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/project-sidebar/index.js", () => ({
  ProjectDirectoryProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/root/WorkspaceSettingsLayer.js", () => ({
  WorkspaceSettingsLayer: ({ isWebRemoteControl }: { isWebRemoteControl?: boolean }) =>
    createElement(ZbotSettingsSection, { isWebRemoteControl, workspacePath: "/workspace" }),
}));
vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useBaseWorkspaceServices: () => ({ zbotService: host.service }),
  useWorkspaceServices: () => ({ zbotService: host.remote }),
}));
vi.mock("@/store/TabStoreProvider.js", () => ({
  useTabStoreApi: () => ({ getState: () => ({}) }),
}));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  host.service = undefined;
  host.remote = undefined;
});

const off: ZbotOverview = { enabled: false, core: null, delegations: [], attention: [] };
const on: ZbotOverview = {
  enabled: true,
  core: { workspacePath: "/zbot/core", projectId: "p" },
  delegations: [],
  attention: [],
};

function zbotService(initial: ZbotOverview, setEnabled: IZbotService["setEnabled"]) {
  let current = initial;
  host.service = {
    getOverview: vi.fn(async () => current),
    setEnabled: vi.fn(async (enabled: boolean) => {
      const next = await setEnabled(enabled);
      current = next;
      return next;
    }),
    getSoul: vi.fn(async () => ({ name: "", content: "", revision: "v0" })),
    onDidChange: () => ({ dispose: () => undefined }),
  };
  return host.service;
}

const toggle = () => screen.getByTestId("zbot-settings-enabled");

it("服务不可用时开关不可操作", async () => {
  render(createElement(ZbotSettingsSection));
  expect(toggle().hasAttribute("disabled")).toBe(true);
});

it("开关反映 Host 的启用状态，关闭后再打开都经 Zbot 服务写入", async () => {
  const service = zbotService(on, async (enabled) => (enabled ? on : off));
  render(createElement(ZbotSettingsSection));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));

  fireEvent.click(toggle());
  await waitFor(() => expect(service.setEnabled).toHaveBeenLastCalledWith(false));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));

  fireEvent.click(toggle());
  await waitFor(() => expect(service.setEnabled).toHaveBeenLastCalledWith(true));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  expect(service.getOverview).toHaveBeenCalledTimes(1);
});

it("写入失败时提示并保持原状态", async () => {
  zbotService(on, async () => {
    throw new Error("plugin config locked");
  });
  render(createElement(ZbotSettingsSection));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(toggle());
  await waitFor(() => expect(toast).toHaveBeenCalledWith("zbot.settings.saveError"));
  expect(toggle().getAttribute("aria-checked")).toBe("true");
});

// OW-P075：桌面 Source Server 工作区仍读本机，远控设置必须从已配对的工作区服务读取。
it("远控读取配对服务，桌面切换工作区时使用本机服务", async () => {
  const local = zbotService(on, async () => off);
  host.remote = { getOverview: vi.fn(async () => off), onDidChange: () => ({ dispose: vi.fn() }) };
  const workspace = (remote: boolean) =>
    createElement(RootWorkspaceContent, {
      isSettingsTabActive: true,
      workspaceShellPath: "/workspace",
      activeWorkspacePath: "/workspace",
      ...(remote ? { webRemoteControlWorkspaceSwitcher: {} } : {}),
    } as never);
  const view = render(workspace(true));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
  expect(host.remote.getOverview).toHaveBeenCalledTimes(1);
  expect(local.getOverview).not.toHaveBeenCalled();
  view.rerender(workspace(false));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  expect(local.getOverview).toHaveBeenCalledTimes(1);
});

// @vitest-environment jsdom
// OZ-F015：原生 Zbot 入口与面板（docs/specs/zbot-openzwork.md「界面」）。
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, Fragment, useLayoutEffect, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { IZbotService, ZbotOverview, ZbotDeliveryFiles } from "@zcode/services";
import { addWorkspacePathOpenRequestListener } from "@/lib/workspacePathNavigation.js";
import { toast } from "@/components/ui/toast.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import {
  ZbotNavEntry as Entry,
  useZbotWorkspace,
  ZbotWorkspaceBoundary,
  ZbotStage,
} from "@/zbot-openzwork/index.js";

function ZbotNavEntry({
  wide = false,
  ...props
}: ComponentProps<typeof Entry> & {
  wide?: boolean;
  activeTaskId?: string;
  draftFocusVersion?: number;
  openRemote?: () => Promise<void>;
}) {
  const value = useZbotWorkspace(props);
  const setWide = value.setWide;
  useLayoutEffect(() => setWide(wide), [setWide, wide]);
  return createElement(ZbotWorkspaceBoundary, {
    value,
    children: createElement(
      Fragment,
      null,
      createElement(Entry, props),
      createElement(ZbotStage, { children: null }),
    ),
  });
}

const host = vi.hoisted(() => ({
  service: undefined as Partial<IZbotService> | undefined,
  remote: undefined as Partial<IZbotService> | undefined,
  terminal: undefined as
    | undefined
    | {
        onDynamicTaskTerminalOutcome: (id: string) => (listener: () => void) => { dispose(): void };
      },
  activeTask: vi.fn(async () => ({ status: "opened" as const })),
  addTab: vi.fn(),
  activateTabByPath: vi.fn(() => true),
}));

vi.mock("@/hooks/useServices.js", () => ({ useServices: () => ({}) }));
vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useBaseWorkspaceServices: () => ({ zbotService: host.service, zcodeTaskService: host.terminal }),
  useWorkspaceServices: () => ({ zbotService: host.remote }),
}));
vi.mock("@/store/TabStoreProvider.js", () => ({
  useTabStoreApi: () => ({
    getState: () => ({ activateTabByPath: host.activateTabByPath, addTab: host.addTab }),
  }),
}));
vi.mock("@/store/zcodeSessionStore.js", () => ({
  useZCodeSessionStore: { getState: () => ({ setActiveTaskId: host.activeTask }) },
}));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    intl: {
      formatMessage: ({ id }: { id: string }, values?: Record<string, unknown>) =>
        values ? `${id}:${JSON.stringify(values)}` : id,
    },
  }),
}));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
// 就地处理的数据面另有测试（zbotInteraction-openzwork.test.ts）；这里只看列表的展开与收起。
vi.mock("@/zbot-openzwork/ZbotInteraction.js", () => ({
  ZbotInteraction: (props: { session: { sessionId: string }; onSettled?: () => unknown }) =>
    createElement(
      "button",
      { "data-testid": "zbot-interaction-stub", onClick: () => void props.onSettled?.() },
      props.session.sessionId,
    ),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  host.service = undefined;
  host.remote = undefined;
  host.terminal = undefined;
});

const coreSession = { sourceServerId: "local", workspacePath: "/zbot/core", sessionId: "core-1" };

function zbotService(
  overview: ZbotOverview,
  extra: Partial<IZbotService> = {},
): Partial<IZbotService> {
  host.service = {
    getOverview: vi.fn(async () => overview),
    onDidChange: () => ({ dispose: () => undefined }),
    getSoul: vi.fn(async () => ({ name: "", content: "# Zbot\n", revision: "r0" })),
    ...extra,
  };
  return host.service;
}

it("点击主助理或小 bot 直达独立会话，折叠只隐藏下属", async () => {
  zbotService({
    enabled: true,
    core: { workspacePath: coreSession.workspacePath, projectId: "p", session: coreSession },
    companions: [
      {
        name: "论文助理",
        session: {
          ...coreSession,
          workspacePath: "/paper",
          workspaceIdentity: "paper-identity",
          sessionId: "worker",
        },
      },
    ],
    delegations: [],
    attention: [],
  });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-open"));
  expect(host.activeTask).toHaveBeenCalledWith("/zbot/core", "core-1", undefined);
  expect(screen.queryByTestId("zbot-dialog")).toBeNull();
  fireEvent.click(screen.getByTestId("zbot-sidebar-companion"));
  expect(host.activeTask).toHaveBeenCalledWith("/paper", "worker", "paper-identity");
  fireEvent.click(screen.getByRole("button", { name: "zbot.tabs.companions" }));
  expect(screen.queryByTestId("zbot-sidebar-companion")).toBeNull();
  expect(screen.getByTestId("zbot-sidebar-open")).toBeTruthy();
});

it("关闭首发页后收到创建回执，保留用户当前所在的会话", async () => {
  const result = Promise.withResolvers<Awaited<ReturnType<IZbotService["startCore"]>>>();
  const startCore = vi.fn(() => result.promise);
  zbotService({ enabled: true, core: null, delegations: [], attention: [] }, { startCore });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-open"));
  fireEvent.change(screen.getByTestId("zbot-start-input"), { target: { value: "准备周报" } });
  fireEvent.click(screen.getByTestId("zbot-start-send"));
  expect(startCore).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "zbot.work.close" }));
  await act(async () => result.resolve({ creation: "created", session: coreSession }));
  expect(host.activeTask).not.toHaveBeenCalled();
  expect(screen.queryByTestId("zbot-welcome")).toBeNull();
});

it("其他窗口率先创建时保留未发送文字，由用户复制并打开已有对话", async () => {
  const startCore = vi.fn(async () => ({ creation: "existing" as const, session: coreSession }));
  zbotService({ enabled: true, core: null, delegations: [], attention: [] }, { startCore });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-open"));
  fireEvent.change(screen.getByTestId("zbot-start-input"), { target: { value: "准备周报" } });
  fireEvent.click(screen.getByTestId("zbot-start-send"));
  await act(async () => {});
  expect(host.activeTask).not.toHaveBeenCalled();
  expect((screen.getByTestId("zbot-start-input") as HTMLTextAreaElement).value).toBe("准备周报");
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    fireEvent.click(screen.getByTestId("zbot-start-copy"));
    await waitFor(() =>
      expect(host.activeTask).toHaveBeenCalledWith("/zbot/core", "core-1", undefined),
    );
    expect(writeText).toHaveBeenCalledWith("准备周报");
    expect(startCore).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("未启用或服务不可用时不显示入口", async () => {
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  expect(screen.queryByTestId("zbot-sidebar-open")).toBeNull();
  zbotService({ enabled: false, core: null, delegations: [], attention: [] });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  await waitFor(() => expect(host.service?.getOverview).toHaveBeenCalled());
  expect(screen.queryByTestId("zbot-sidebar-open")).toBeNull();
});

it("自动运行的上限从 Host 读取，用本次改动保存，额度必须是正整数", async () => {
  const usage = {
    dailyLimit: 50,
    minimumIntervalMinutes: 15,
    day: "2026-12-07",
    used: 3,
    skipped: [],
  };
  const save = vi.fn(async () => ({ ...usage, dailyLimit: 3 }));
  zbotService(
    {
      enabled: true,
      core: { workspacePath: "/zbot/core", projectId: "p", session: coreSession },
      delegations: [],
      attention: [],
    },
    {
      getAutomaticUsage: vi.fn(async () => usage),
      updateAutomaticSettings: save,
    },
  );
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
  fireEvent.click(await screen.findByTestId("zbot-preferences"));
  fireEvent.mouseDown(await screen.findByTestId("zbot-tab-automatic"), { button: 0 });
  const input = (await screen.findByTestId("zbot-automatic-limit")) as HTMLInputElement;
  expect(input.value).toBe("50");
  fireEvent.change(input, { target: { value: "0" } });
  expect((screen.getByTestId("zbot-automatic-save") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(input, { target: { value: "3" } });
  fireEvent.click(screen.getByTestId("zbot-automatic-save"));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ dailyLimit: 3 }));
});

it("插件启用状态变化后，侧栏入口随之出现", async () => {
  const service = zbotService({ enabled: false, core: null, delegations: [], attention: [] });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  await waitFor(() => expect(service?.getOverview).toHaveBeenCalled());
  expect(screen.queryByTestId("zbot-sidebar-open")).toBeNull();
  vi.mocked(service!.getOverview!).mockResolvedValue({
    enabled: true,
    core: { workspacePath: "/zbot/core", projectId: "p" },
    delegations: [],
    attention: [],
  });
  act(() => {
    usePluginManagementStore.setState({
      plugins: [{ id: "zbot@zcode-plugins-official", enabled: true }] as never,
    });
  });
  expect(await screen.findByTestId("zbot-sidebar-open")).toBeTruthy();
});

it("没有核心会话时用第一条消息创建并打开它", async () => {
  const service = zbotService(
    {
      enabled: true,
      core: { workspacePath: "/zbot/core", projectId: "p" },
      delegations: [],
      attention: [{ session: { ...coreSession, sessionId: "t1" }, title: "等待审批的任务" }],
    },
    { startCore: vi.fn(async () => ({ creation: "created" as const, session: coreSession })) },
  );
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  const entry = await screen.findByTestId("zbot-sidebar-open");
  expect(entry.textContent).toContain("1");
  fireEvent.click(entry);
  expect(screen.queryByTestId("zbot-dialog")).toBeNull();
  fireEvent.change(await screen.findByTestId("zbot-start-input"), {
    target: { value: "看看今天的进展" },
  });
  fireEvent.click(screen.getByTestId("zbot-start-send"));
  await waitFor(() =>
    expect(service?.startCore).toHaveBeenCalledWith({
      prompt: "看看今天的进展",
      requestId: expect.any(String),
    }),
  );
  await waitFor(() =>
    expect(host.activeTask).toHaveBeenCalledWith("/zbot/core", "core-1", undefined),
  );
  expect(host.activateTabByPath).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByTestId("zbot-dialog")).toBeNull());
});

it("已有核心会话时打开对话，委托列表按状态展示", async () => {
  zbotService({
    enabled: true,
    core: { workspacePath: "/zbot/core", projectId: "p", session: coreSession },
    delegations: [
      {
        id: "d1",
        assistantId: "core",
        target: { ...coreSession, workspacePath: "/work/a", sessionId: "t1" },
        title: "修复 CI",
        commandId: "c1",
        kind: "send",
        status: "completed",
        createdAt: 1,
        settledAt: 2,
        preview: "已修复",
      },
    ],
    attention: [],
  });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
  const list = await screen.findByTestId("zbot-delegation-list");
  expect(list.textContent).toContain("修复 CI");
  expect(list.textContent).toContain("zbot.status.completed");
  fireEvent.click(screen.getByTestId("zbot-open-chat"));
  expect(host.activeTask).toHaveBeenCalledWith("/zbot/core", "core-1", undefined);
});

it("工作台打开后重读待处理，概览直接显示待审批任务", async () => {
  const empty: ZbotOverview = {
    enabled: true,
    core: { workspacePath: "/zbot/core", projectId: "p", session: coreSession },
    delegations: [],
    attention: [],
  };
  let current = empty;
  zbotService(empty, { getOverview: vi.fn(async () => current) });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  const entry = await screen.findByTestId("zbot-sidebar-manage");
  // 入口挂载时还没有待处理；本人点开前，另一条会话停在了审批。
  current = {
    ...empty,
    attention: [
      { session: { ...coreSession, workspacePath: "/work/app", sessionId: "t1" }, title: "等审批" },
    ],
  };
  fireEvent.click(entry);
  expect((await screen.findByTestId("zbot-attention-list")).textContent).toContain("等审批");
  expect(screen.getByTestId("zbot-tab-attention").getAttribute("aria-selected")).toBe("true");
});

it("待处理事项可以在这里处理：打开面板时重读列表，处理完再重读，展开后可以收起", async () => {
  const service = zbotService({
    enabled: true,
    core: { workspacePath: "/zbot/core", projectId: "p", session: coreSession },
    delegations: [],
    attention: [
      {
        session: { ...coreSession, workspacePath: "/work/app", sessionId: "t1" },
        title: "等待审批的任务",
        attention: { kind: "approval", message: "允许写入？" },
      },
    ],
  });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  const entry = await screen.findByTestId("zbot-sidebar-manage");
  await waitFor(() => expect(service.getOverview).toHaveBeenCalled());
  // 其他会话的待处理变化不发变化事件：打开面板时重读一次。
  const beforeOpen = vi.mocked(service.getOverview!).mock.calls.length;
  fireEvent.click(entry);
  await waitFor(() => expect(service.getOverview).toHaveBeenCalledTimes(beforeOpen + 1));
  const handle = await screen.findByTestId("zbot-attention-handle");
  expect(screen.queryByTestId("zbot-interaction-stub")).toBeNull();
  fireEvent.click(handle);
  const inline = await screen.findByTestId("zbot-interaction-stub");
  expect(inline.textContent).toBe("t1");
  expect(handle.getAttribute("aria-expanded")).toBe("true");
  // 就地处理完，面板重读列表和侧栏数量。
  fireEvent.click(inline);
  await waitFor(() => expect(service.getOverview).toHaveBeenCalledTimes(beforeOpen + 2));
  fireEvent.click(handle);
  expect(screen.queryByTestId("zbot-interaction-stub")).toBeNull();
});

it.each(["旧结果", "旧错误"])("较晚返回的%s不能恢复已清除的待处理角标或隐藏入口", async (late) => {
  const old = Promise.withResolvers<ZbotOverview>();
  const fresh = Promise.withResolvers<ZbotOverview>();
  const empty = { enabled: true, core: null, delegations: [], attention: [] };
  const getOverview = vi
    .fn()
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(fresh.promise)
    .mockResolvedValue(empty);
  zbotService(empty, { getOverview });
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  expect(getOverview).toHaveBeenCalledTimes(1);
  act(() => usePluginManagementStore.setState({ plugins: [] }));
  await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
  await act(async () => fresh.resolve(empty));
  await act(async () => {
    if (late === "旧错误") old.reject(new Error("old Host closed"));
    else old.resolve({ ...empty, attention: [{ session: coreSession, title: "已处理" }] });
  });
  expect(screen.getByTestId("zbot-sidebar-open").querySelector("[aria-label]")).toBeNull();
});

it("侧栏未能打开工作区时保留面板", async () => {
  zbotService({
    enabled: true,
    core: { workspacePath: "/zbot/core", projectId: "p", session: coreSession },
    delegations: [],
    attention: [],
  });
  const navigateToTask = vi.fn(async () => ({ status: "unavailable" as const }));
  render(createElement(ZbotNavEntry, { navigateToTask }));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
  fireEvent.click(await screen.findByTestId("zbot-open-chat"));
  await waitFor(() => expect(navigateToTask).toHaveBeenCalledTimes(1));
  expect(screen.getByTestId("zbot-dialog")).toBeTruthy();
});

function workspaceFiles() {
  const base: ZbotDeliveryFiles = {
    files: [
      {
        path: "/zbot/core/report.md",
        relativePath: "report.md",
        title: "Zbot",
        source: "assistant",
        size: 82,
        modifiedAt: 100,
        session: coreSession,
      },
      {
        path: "/other/report.md",
        relativePath: "report.md",
        title: "进度跟踪",
        source: "delegation",
        size: 80,
        modifiedAt: 90,
        session: {
          sourceServerId: "local",
          sessionId: "other",
          workspacePath: "/other",
          workspaceIdentity: "project-id",
        },
      },
    ],
    partial: false,
  };
  const list = vi.fn(async () => base);
  zbotService(
    {
      enabled: true,
      core: { workspacePath: coreSession.workspacePath, projectId: "p", session: coreSession },
      delegations: [],
      attention: [],
    },
    { listDeliveryFiles: list },
  );
  render(createElement(ZbotNavEntry, { navigateToTask: host.activeTask }));
  return { base, list };
}

it("ZB-37 打开同名交付文件使用来源身份，来源按钮只跳转对应会话", async () => {
  const opened = vi.fn();
  const cleanupOpen = addWorkspacePathOpenRequestListener(opened);
  try {
    const { base } = workspaceFiles();
    fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
    fireEvent.click((await screen.findAllByTestId("zbot-delivery-file"))[1]!);
    await waitFor(() =>
      expect(opened).toHaveBeenCalledWith(
        expect.objectContaining({
          path: base.files[1]!.path,
          workspacePath: "/other",
          workspaceIdentity: "project-id",
          serviceScope: "base-local",
        }),
      ),
    );
    expect(host.activeTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("zbot-sidebar-manage"));
    fireEvent.click((await screen.findAllByTestId("zbot-delivery-source"))[1]!);
    await waitFor(() =>
      expect(host.activeTask).toHaveBeenCalledWith("/other", "other", "project-id"),
    );
    expect(opened).toHaveBeenCalledOnce();
  } finally {
    cleanupOpen();
  }
});

it("ZB-37 重新核对后文件已移走，刷新列表并拒绝打开原路径", async () => {
  const opened = vi.fn();
  const cleanupOpen = addWorkspacePathOpenRequestListener(opened);
  try {
    const { base, list } = workspaceFiles();
    fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
    const files = await screen.findAllByTestId("zbot-delivery-file");
    list.mockResolvedValue({ files: [base.files[0]!], partial: false });
    fireEvent.click(files[1]!);
    await waitFor(() => expect(screen.getAllByTestId("zbot-delivery-file")).toHaveLength(1));
    expect(toast).toHaveBeenCalledWith("zbot.files.missing", { variant: "warning" });
    expect(opened).not.toHaveBeenCalled();
  } finally {
    cleanupOpen();
  }
});

it("ZB-37 助理完成时刷新文件，关闭工作台后不处理迟到预览", async () => {
  let completed: (() => void) | undefined;
  const dispose = vi.fn();
  host.terminal = {
    onDynamicTaskTerminalOutcome: (id) => (callback) => {
      expect(id).toBe("core-1");
      completed = callback;
      return { dispose };
    },
  };
  const { base, list } = workspaceFiles();
  const opened = vi.fn();
  const cleanupOpen = addWorkspacePathOpenRequestListener(opened);
  try {
    fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
    await screen.findAllByTestId("zbot-delivery-file");
    list.mockResolvedValue({ files: [base.files[1]!], partial: false });
    await act(async () => {
      completed!();
    });
    expect(screen.getAllByTestId("zbot-delivery-file")).toHaveLength(1);
    const pending = Promise.withResolvers<ZbotDeliveryFiles>();
    list.mockImplementationOnce(() => pending.promise);
    fireEvent.click(screen.getByTestId("zbot-delivery-file"));
    fireEvent.click(screen.getByTestId("zbot-workbench-close"));
    await act(async () => pending.resolve(base));
    expect(dispose).toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  } finally {
    cleanupOpen();
  }
});

it("ZB-37 最近文件用可访问名称标明来源和同名目录", async () => {
  const { base } = workspaceFiles();
  base.files.push({
    ...base.files[0]!,
    path: "/zbot/core/资料/report.md",
    relativePath: "资料/report.md",
  });
  fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
  const entries = await screen.findAllByTestId("zbot-delivery-file");
  expect(entries[2]?.textContent).toContain("资料");
  const labels = entries.map((e) => e.getAttribute("aria-label"));
  expect(new Set(labels).size).toBe(3);
  expect(labels[1]).toContain("进度跟踪");
  expect(labels[2]).toContain("资料/report.md");
  expect(screen.getByTestId("zbot-activity-summary").textContent).toContain("0");
});

it("ZB-37 点击预览与助理结束刷新重叠时，按最近一次点击和最新列表只打开一次", async () => {
  let refresh: (() => void) | undefined;
  host.terminal = {
    onDynamicTaskTerminalOutcome: () => (cb) => {
      refresh = cb;
      return { dispose() {} };
    },
  };
  const { base, list } = workspaceFiles();
  const opened = vi.fn();
  const cleanupOpen = addWorkspacePathOpenRequestListener(opened);
  try {
    fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
    const files = await screen.findAllByTestId("zbot-delivery-file");
    const first = Promise.withResolvers<ZbotDeliveryFiles>();
    const second = Promise.withResolvers<ZbotDeliveryFiles>();
    list.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    fireEvent.click(files[0]!);
    fireEvent.click(files[1]!);
    await act(async () => refresh!());
    await act(async () => second.resolve(base));
    await act(async () => first.resolve(base));
    expect(opened).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ path: base.files[1]!.path }));
  } finally {
    cleanupOpen();
  }
});

it("ZB-39 右栏与抽屉切换不重建角色表单，不提交未保存文字", async () => {
  const saveSoul = vi.fn();
  const service = zbotService({ enabled: true, delegations: [], attention: [] }, { saveSoul });
  const view = (wide: boolean) =>
    createElement(ZbotNavEntry, { wide, navigateToTask: host.activeTask });
  const screenView = render(view(true));
  fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
  fireEvent.click(await screen.findByTestId("zbot-preferences"));
  const field = (await screen.findByTestId("zbot-soul-content")) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "尚未保存的角色要求" } });
  for (const wide of [false, true]) {
    screenView.rerender(view(wide));
    expect(!!screen.queryByTestId("zbot-workbench")).toBe(wide);
    expect(screen.queryByTestId("zbot-soul-content")).toBe(field);
    expect(field.value).toBe("尚未保存的角色要求");
  }
  expect(service.getSoul).toHaveBeenCalledOnce();
  expect(saveSoul).not.toHaveBeenCalled();
});

it("ZB-39 主会话的默认工作台缩窄时只保留已开始的返工编辑", async () => {
  zbotService({
    enabled: true,
    core: { workspacePath: coreSession.workspacePath, projectId: "p", session: coreSession },
    delegations: [
      {
        id: "a",
        assistantId: "core",
        target: { ...coreSession, sessionId: "worker" },
        title: "校对周报",
        commandId: "c1",
        kind: "send",
        status: "completed",
        createdAt: 1,
        settledAt: 2,
        preview: "初稿已完成",
      },
    ],
    attention: [],
  });
  const view = (wide: boolean) =>
    createElement(ZbotNavEntry, {
      wide,
      navigateToTask: host.activeTask,
      workspacePath: coreSession.workspacePath,
      activeTaskId: coreSession.sessionId,
    });
  const current = render(view(true));
  await screen.findByTestId("zbot-workbench");
  current.rerender(view(false));
  expect(screen.queryByTestId("zbot-dialog")).toBeNull();
  current.rerender(view(true));
  fireEvent.click(await screen.findByText("校对周报"));
  const field = (await screen.findByPlaceholderText(
    "zbot.delegation.revisionPlaceholder",
  )) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "补上负责人" } });
  current.rerender(view(false));
  expect(screen.queryByDisplayValue("补上负责人")).toBe(field);
  fireEvent.click(screen.getByTestId("zbot-workbench-close"));
  expect(screen.queryByTestId("zbot-dialog")).toBeNull();
});

it("远控首发已接纳而任务树尚未刷新时，按 Host 返回的目标打开，不重复提交", async () => {
  const startCore = vi.fn(async () => ({ creation: "created" as const, session: coreSession }));
  host.remote = zbotService(
    { enabled: true, core: null, delegations: [], attention: [] },
    { startCore },
  );
  const navigateToTask = vi.fn(async () => ({
    status: "unavailable" as const,
    reason: "project.task-not-found",
  }));
  const openRemote = vi.fn(async () => {});
  render(
    createElement(ZbotNavEntry, {
      navigateToTask,
      openRemote,
      isWebRemoteControl: true,
      workspacePath: "/project",
    }),
  );
  fireEvent.click(await screen.findByTestId("zbot-sidebar-open"));
  fireEvent.change(await screen.findByTestId("zbot-start-input"), { target: { value: "首发" } });
  fireEvent.click(screen.getByTestId("zbot-start-send"));
  await waitFor(() => expect(openRemote).toHaveBeenCalledWith(coreSession));
  expect(startCore).toHaveBeenCalledOnce();
  expect(screen.queryByTestId("zbot-welcome")).toBeNull();
});

it.each([
  ["project.task-not-found", true],
  ["project.navigation-cancelled", false],
  ["project.remote-notified", false],
] as const)("远控小 bot 的目录导航返回 %s 时只对缺行使用 Host 引用", async (reason, retry) => {
  const session = { ...coreSession, workspacePath: "/paper", sessionId: "worker" };
  host.remote = zbotService({
    enabled: true,
    core: null,
    companions: [{ name: "论文助理", session }],
    delegations: [],
    attention: [],
  });
  const navigateToTask = vi.fn(async () => ({ status: "unavailable" as const, reason }));
  const openRemote = vi.fn(async () => {});
  render(
    createElement(ZbotNavEntry, {
      navigateToTask,
      openRemote,
      isWebRemoteControl: true,
      workspacePath: "/project",
    }),
  );
  const companion = await screen.findByTestId("zbot-sidebar-companion");
  await act(async () => {
    fireEvent.click(companion);
  });
  expect(navigateToTask).toHaveBeenCalledOnce();
  if (retry) expect(openRemote).toHaveBeenCalledWith(session);
  else expect(openRemote).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});

it("同一工作区再次新建普通草稿时退出助理首发页", async () => {
  zbotService({ enabled: true, core: null, delegations: [], attention: [] });
  const view = render(
    createElement(ZbotNavEntry, { navigateToTask: host.activeTask, draftFocusVersion: 0 }),
  );
  fireEvent.click(await screen.findByTestId("zbot-sidebar-open"));
  expect(await screen.findByTestId("zbot-welcome")).toBeTruthy();
  view.rerender(
    createElement(ZbotNavEntry, { navigateToTask: host.activeTask, draftFocusVersion: 1 }),
  );
  expect(screen.queryByTestId("zbot-welcome")).toBeNull();
});

it.each([
  "准备失败",
  "已接纳",
  "改稿后接纳",
  "回执待核实",
  "重开后回执",
  "主动关闭",
  "收起",
  "切换服务",
  "切换任务",
  "换绑核心",
  "同号换目标",
] as const)("ZB-44 返工中读到停用，工作台卸载后重开：%s", async (phase) => {
  const receipt = Promise.withResolvers<Awaited<ReturnType<IZbotService["requestRevision"]>>>();
  const requestRevision = vi
    .fn<IZbotService["requestRevision"]>()
    .mockReturnValueOnce(receipt.promise)
    .mockResolvedValue({ admission: "accepted" });
  let notify = () => {};
  const original: ZbotOverview = {
    enabled: true,
    core: { workspacePath: coreSession.workspacePath, projectId: "p", session: coreSession },
    attention: [],
    delegations: [
      {
        id: "a",
        assistantId: "core",
        target: { ...coreSession, sessionId: "worker" },
        title: "校对周报",
        commandId: "cmd",
        kind: "send",
        status: "completed",
        createdAt: 1,
        settledAt: 2,
      },
    ],
  };
  let overview = original;
  const service = zbotService(original, {
    getOverview: async () => overview,
    requestRevision,
    onDidChange: (listener) => {
      notify = () => listener();
      return { dispose() {} };
    },
  });
  const view = (activeTaskId = coreSession.sessionId) =>
    createElement(ZbotNavEntry, {
      wide: true,
      navigateToTask: host.activeTask,
      workspacePath: coreSession.workspacePath,
      activeTaskId,
    });
  const page = render(view());
  const open = async () => {
    if (!screen.queryByTestId("zbot-dialog"))
      fireEvent.click(await screen.findByTestId("zbot-sidebar-manage"));
    if (!screen.queryByRole("textbox")) fireEvent.click(await screen.findByText("校对周报"));
    return screen.findByRole("textbox");
  };
  await screen.findByTestId("zbot-dialog");
  fireEvent.change(await open(), { target: { value: "稿 A" } });
  const submit = () => screen.getByRole("button", { name: "zbot.delegation.revision" });
  fireEvent.click(submit());
  if (phase === "改稿后接纳" || phase === "回执待核实")
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "稿 B" } });
  if (phase === "主动关闭") fireEvent.click(screen.getByTestId("zbot-workbench-close"));
  if (phase === "收起") fireEvent.click(screen.getByText("校对周报"));
  overview = { enabled: false, attention: [], core: null, delegations: [] };
  await act(async () => notify());
  expect(screen.queryByTestId("zbot-dialog")).toBeNull();
  if (phase === "切换服务") host.service = { ...service };
  page.rerender(view(phase === "切换任务" ? "other" : coreSession.sessionId));
  await act(async () => {
    if (phase === "重开后回执") return;
    if (phase === "已接纳" || phase === "改稿后接纳" || phase === "回执待核实")
      receipt.resolve({
        admission: phase === "回执待核实" ? "unknown" : "accepted",
        delegationId: "revision",
      });
    else receipt.reject(new Error("cancelled"));
  });
  overview = original;
  if (phase === "换绑核心")
    overview = {
      ...original,
      core: { ...original.core!, session: { ...coreSession, sessionId: "new-core" } },
    };
  if (phase === "同号换目标")
    overview = {
      ...original,
      delegations: original.delegations.map((d) => ({
        ...d,
        target: { ...d.target, workspaceIdentity: "unrelated" },
      })),
    };
  await act(async () => notify());
  await screen.findByTestId("zbot-sidebar-manage");
  expect(requestRevision).toHaveBeenCalledTimes(1);
  if (phase === "重开后回执") {
    expect(await open()).toHaveProperty("value", "稿 A");
    expect(submit()).toHaveProperty("disabled", true);
    await act(async () => receipt.resolve({ admission: "accepted" }));
    expect(screen.queryByRole("textbox")).toBeNull();
  } else if (phase === "准备失败") {
    expect(await open()).toHaveProperty("value", "稿 A");
    fireEvent.click(submit());
    await waitFor(() => expect(requestRevision).toHaveBeenCalledTimes(2));
    expect(requestRevision.mock.calls[1]).toEqual(requestRevision.mock.calls[0]);
  } else if (phase === "改稿后接纳" || phase === "回执待核实") {
    expect(await open()).toHaveProperty("value", "稿 B");
    if (phase === "回执待核实") {
      fireEvent.click(
        within(screen.getByTestId("zbot-delegation-list")).getByRole("button", {
          name: "zbot.work.refresh",
        }),
      );
      expect(requestRevision).toHaveBeenCalledTimes(1);
    } else expect(screen.getByRole("button", { name: "zbot.delegation.submitNew" })).toBeTruthy();
  } else {
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(await open()).toHaveProperty("value", "");
  }
});

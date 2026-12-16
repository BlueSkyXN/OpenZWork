// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ProjectTaskRows } from "@/project-sidebar/ProjectTaskRows.js";
import type { ProjectTask } from "@/project-sidebar/contract.js";

const directory = vi.hoisted(() => ({
  moveTask: vi.fn().mockResolvedValue(undefined),
  refresh: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/project-sidebar/ProjectDirectoryProvider.js", () => ({
  useProjectDirectory: () => ({
    groups: { available: true, parents: new Map(), structure: { groups: [] } },
  }),
  useProjectSelectionDirectory: () => {
    const projects = [
      { id: "current", hostId: "local", name: "当前项目" },
      { id: "target", hostId: "local", name: "目标项目" },
      { id: "foreign", hostId: "other", name: "其他设备" },
      { id: "deleted", hostId: "local", name: "已删除项目", deleted: true },
    ];
    return { projects, allProjects: projects, service: directory, refresh: directory.refresh };
  },
}));
vi.mock("@/project-sidebar/useProjectTaskActions.js", () => ({
  useProjectTaskActions: () => ({}),
}));
vi.mock("@/hooks/useConfirmDialog.js", () => ({ useConfirmDialog: () => vi.fn() }));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    locale: "zh-CN",
    intl: { formatMessage: ({ id }: { id: string }) => id },
  }),
}));
vi.mock("@/store/TabStoreProvider.js", () => ({
  useTabStore: () => vi.fn(),
  useOptionalTabStore: () => false,
}));
vi.mock("@/hooks/useTaskInteractionAutoResolutionSnooze.js", () => ({
  useTaskInteractionAutoResolutionSnooze: () => vi.fn(),
}));
vi.mock("@/useTaskListItemContextActions.js", () => ({
  useTaskListItemContextActions: () => {
    const file = { loading: false, path: null, exists: false };
    return { taskSessionFile: file, taskNativeSessionLogFile: file, providerConfigFile: file };
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each(["project", "pinned", "timeline", "unread"] as const)(
  "TPM01/04：%s 任务行同时保留项目和分组菜单，移动沿用原任务地址",
  async (kind) => {
    const task: ProjectTask = {
      taskId: "example",
      title: "示例任务",
      workspacePath: "/work",
      hostId: "local",
      projectId: "current",
      pinned: kind === "pinned",
      archived: false,
      mode: "default",
      traceId: "example",
      createdAt: 1,
      updatedAt: 1,
      unreadAt: 1,
    };
    render(
      createElement(
        TooltipProvider,
        {},
        createElement(ProjectTaskRows, {
          kind,
          tasks: [task],
          onSelect: vi.fn(),
          refresh: directory.refresh,
        }),
      ),
    );
    fireEvent.contextMenu(screen.getByTestId("task-item-example"));
    expect(await screen.findByTestId("task-group-move-menu")).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("task-project-move-menu"), { key: "ArrowRight" });
    const target = await screen.findByText("目标项目");
    expect(
      screen.getByText("当前项目").closest('[role="menuitem"]')?.hasAttribute("data-disabled"),
    ).toBe(true);
    expect(screen.queryByText("其他设备")).toBeNull();
    expect(screen.queryByText("已删除项目")).toBeNull();
    fireEvent.click(target);
    await waitFor(() => expect(directory.refresh).toHaveBeenCalledOnce());
    expect(directory.moveTask).toHaveBeenCalledExactlyOnceWith({
      task: { taskId: task.taskId, workspacePath: task.workspacePath },
      hostId: "local",
      projectId: "target",
    });
  },
);

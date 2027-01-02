// @vitest-environment jsdom
// OZ-F015：Zbot 小 bot 列表与创建表单（docs/specs/zbot-openzwork.md「小 bot」）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IZbotCompanionService, IZbotService, ZbotCompanion } from "@zcode/services";
import { ZbotCompanions } from "@/zbot-openzwork/ZbotCompanions.js";

const host = vi.hoisted(() => ({
  openSettingsTab: vi.fn(),
}));

vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    intl: {
      formatMessage: ({ id }: { id: string }, values?: Record<string, unknown>) =>
        values ? `${id}:${JSON.stringify(values)}` : id,
    },
  }),
}));
vi.mock("@/store/TabStoreProvider.js", () => ({
  useTabStoreApi: () => ({ getState: () => ({ openSettingsTab: host.openSettingsTab }) }),
}));
vi.mock("@/hooks/useModelSelectionView.js", () => ({
  useModelSelectionServiceView: () => ({
    state: { status: "unavailable", reason: "missing-target" },
  }),
}));

beforeEach(() => {
  // Radix Checkbox 在表单内渲染隐藏同步节点时会使用 ResizeObserver，jsdom 未内置该接口。
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function createMocks(companionsList: ZbotCompanion[], directories: string[] = []) {
  const create = vi.fn(async () => companionsList[0]!);
  const companions = {
    list: vi.fn(async () => ({ companions: companionsList, directories })),
    create,
    resume: vi.fn(),
    remove: vi.fn(),
  } as unknown as IZbotCompanionService;
  const service = {
    onDidChange: () => ({ dispose: () => undefined }),
  } as unknown as IZbotService;
  return { companions, service, create };
}

it("小 bot 列表只展示名字，不再展示已废弃的旧岗位文本", async () => {
  const bot: ZbotCompanion = {
    id: "worker-1",
    name: "资料助理",
    role: "旧岗位文本",
    status: "ready",
    directories: [],
    session: { sourceServerId: "local", workspacePath: "/zbot/worker-1", sessionId: "sess-1" },
  };
  const { companions, service } = createMocks([bot]);

  const { container } = render(
    createElement(ZbotCompanions, {
      companions,
      service,
      open: vi.fn(),
      close: vi.fn(),
    }),
  );

  const list = await screen.findByTestId("zbot-companion-list");
  await waitFor(() => expect(list.textContent).toContain("资料助理"));
  expect(list.textContent).not.toContain("旧岗位文本");
  expect(container.textContent).not.toContain("旧岗位文本");
});

it("创建表单保留岗位输入并随请求提交 role", async () => {
  const { companions, service, create } = createMocks([], ["/work/docs"]);

  render(
    createElement(ZbotCompanions, {
      companions,
      service,
      open: vi.fn(),
      close: vi.fn(),
    }),
  );

  await waitFor(() => expect(companions.list).toHaveBeenCalled());
  const createButton = screen.getByTestId("zbot-companion-create") as HTMLButtonElement;
  expect(createButton.disabled).toBe(true);
  fireEvent.submit(createButton.form!);
  expect(create).not.toHaveBeenCalled();

  fireEvent.change(screen.getByTestId("zbot-companion-name"), { target: { value: "文档助理" } });
  fireEvent.change(screen.getByTestId("zbot-companion-role"), {
    target: { value: "a".repeat(11992) },
  });
  expect(createButton.disabled).toBe(true);
  fireEvent.change(screen.getByTestId("zbot-companion-role"), {
    target: { value: "a".repeat(11991) },
  });
  expect(createButton.disabled).toBe(false);
  fireEvent.change(screen.getByTestId("zbot-companion-role"), {
    target: { value: "汇总周报并校对格式" },
  });
  await waitFor(() => expect(createButton.disabled).toBe(false));

  fireEvent.click(createButton);
  await waitFor(() =>
    expect(create).toHaveBeenCalledWith({
      requestId: expect.any(String),
      name: "文档助理",
      role: "汇总周报并校对格式",
      directories: [],
      chat: { mode: "inherit-core" },
    }),
  );
});

// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppSettings } from "@zcode/shared";
import { OccupationOnboarding } from "@/onboarding/OccupationOnboarding.js";

const { store, platform, services, listeners } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const store = {
    newUserOnboardingOpen: false,
    setNewUserOnboardingOpen(open: boolean) {
      store.newUserOnboardingOpen = open;
    },
    interfaceMode: "coding",
    setInterfaceMode(mode: string) {
      store.interfaceMode = mode;
    },
    requestOnboardingDialog: vi.fn(),
  };
  const platform = {
    onSettingsChanged(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { store, platform, services: { settingService: {} }, listeners };
});

vi.mock("@/hooks/useServices.js", () => ({ useServices: () => services }));
vi.mock("@/hooks/usePlatform.js", () => ({ usePlatform: () => platform }));
vi.mock("@/store/StoreProvider.js", () => ({
  useZCodeStore: (select: (state: typeof store) => unknown) => select(store),
}));
vi.mock("@/shortcuts/useShortcutBindings.js", () => ({
  useEffectiveShortcutBindings: () => ({ toggleInterfaceMode: [], openOnboarding: [] }),
}));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("@/onboarding/OccupationOnboardingVisual.js", () => ({
  OccupationOnboardingVisual: () => null,
}));
vi.mock("@/DesktopWindowControls.js", () => ({ DesktopWindowControls: () => null }));
vi.mock("@/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

afterEach(() => {
  cleanup();
  store.newUserOnboardingOpen = false;
  store.interfaceMode = "coding";
  vi.clearAllMocks();
});

async function open(settings: Partial<AppSettings> = {}) {
  // 使用真实 useSettings 的异步读取、订阅和写后刷新。每次读取都像 Host 一样返回新快照。
  const update = vi.fn(async (patch: Partial<AppSettings>) => {
    Object.assign(settings, patch);
  });
  const get = vi.fn(async () => ({ ...settings }));
  services.settingService = { get, update };
  const page = () => createElement(OccupationOnboarding, { children: "workspace" });
  const view = await act(async () => render(page()));
  expect(screen.getByTestId("onboarding-page")).toBeTruthy();
  async function refresh(patch: Partial<AppSettings> = {}) {
    Object.assign(settings, patch);
    const before = get.mock.calls.length;
    await act(async () => {
      for (const notify of listeners) notify();
    });
    expect(get).toHaveBeenCalledTimes(before + 1);
  }
  function reopen() {
    store.newUserOnboardingOpen = true;
    view.rerender(page());
  }
  return { update, refresh, reopen, settings };
}

const label = (key: string) => screen.getByText(`occupationOnboarding.${key}`);
async function click(key: string) {
  await act(async () => {
    fireEvent.click(label(key));
  });
}

it.each([{}, { replyLanguage: "en" }] as const)(
  "第二步刷新设置 %j 后保留职业，跳过只提交一次",
  async (patch) => {
    const { update, refresh, settings } = await open();
    await click("product");
    await click("continue");
    await refresh(patch);
    expect(screen.getByRole("listitem", { current: "step" }).textContent).toContain("stepMode");
    await click("skip");
    expect(update).not.toHaveBeenCalled();
    await click("skip");
    expect(screen.getByText("workspace")).toBeTruthy();
    expect(update).toHaveBeenCalledTimes(1);
    expect(settings).toMatchObject({
      ...patch,
      onboardingOccupation: "product",
      occupationOnboardingDismissed: true,
      memoryEnabled: false,
      proactiveSuggestionsEnabled: false,
    });
  },
);

it("另一窗口已完成引导时关闭自动展示的页面，不提交本窗口草稿", async () => {
  const { update, refresh } = await open();
  await click("product");
  await click("continue");
  await refresh({ occupationOnboardingDismissed: true });
  expect(screen.getByText("workspace")).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
});

it("应用模式后设置保存失败，刷新仍保留错误和选择，重试成功才退出", async () => {
  const { update, refresh } = await open();
  update.mockRejectedValueOnce(new Error("保存失败"));
  await click("product");
  await click("continue");
  await click("officeMode");
  await click("continue");
  fireEvent.click(screen.getByRole("checkbox", { name: /suggestions/ }));
  await click("start");
  expect(store.interfaceMode).toBe("office");
  await refresh();
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: /suggestions/ }).getAttribute("aria-checked")).toBe(
    "false",
  );
  await click("start");
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
  expect(update.mock.calls[1]?.[0]).toMatchObject({
    onboardingOccupation: "product",
    memoryEnabled: true,
    proactiveSuggestionsEnabled: false,
  });
  expect(screen.getByText("workspace")).toBeTruthy();
});

it("手动打开等待已有偏好，退出只写关闭标记，重开重新读取最新职业", async () => {
  store.newUserOnboardingOpen = true;
  const { update, refresh, reopen } = await open({ onboardingOccupation: "design" });
  expect(label("design").closest("button")?.getAttribute("aria-pressed")).toBe("true");
  await click("product");
  await click("continue");
  await act(async () => {
    fireEvent.keyDown(window, { key: "Escape" });
  });
  expect(screen.getByText("workspace")).toBeTruthy();
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]?.[0]).toEqual({ occupationOnboardingDismissed: true });
  await refresh({ onboardingOccupation: "student" });
  reopen();
  expect(label("student").closest("button")?.getAttribute("aria-pressed")).toBe("true");
});

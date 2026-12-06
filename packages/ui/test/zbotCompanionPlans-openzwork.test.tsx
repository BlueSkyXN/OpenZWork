// @vitest-environment jsdom
import { fireEvent, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { ZbotCompanionSettings } from "@/extension-slots/components/ZbotCompanions-openzwork.js";
import { ZbotRunSettings } from "@/extension-slots/components/ZbotRunSettings-openzwork.js";

const services = vi.hoisted(() => ({
  zbotDesktopService: { companions: vi.fn() },
  extensionGrantsService: { readZbotOverview: vi.fn() },
}));
vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useOptionalBaseWorkspaceServices: () => services,
}));
afterEach(cleanup);

it("关闭实验后，核心接手与未归属计划仍可管理，暂停的计划按原名展开", async () => {
  const base = {
    originalBot: "bot-a",
    originalName: "资料助手",
    originalSession: "old-chat",
    enabled: false,
    status: "paused",
  };
  const plans = [
    { ...base, id: "reassigned", title: "由核心接手", ownerId: "core" },
    { ...base, id: "unassigned", title: "待重新归属", ownerId: null },
    { ...base, id: "owned", title: "岗位已暂停", ownerId: "bot-a", ownerName: "资料助手" },
  ];
  services.zbotDesktopService.companions.mockResolvedValue({
    enabled: false,
    bots: [],
    plans,
    models: [],
    projects: [],
  });
  services.extensionGrantsService.readZbotOverview.mockResolvedValue({
    usage: { daily: 50, minutes: 15, count: 0 },
    plans: plans.map((p) => ({ ...p, managedByRoster: true })),
    tokens: null,
  });
  const page = render(
    <ZCodeIntlProvider initialLocale="zh-CN">
      <ZbotRunSettings />
      <ZbotCompanionSettings />
    </ZCodeIntlProvider>,
  );
  await page.findByText("由核心接手");
  expect(page.getAllByText("由核心接手")).toHaveLength(1);
  expect(page.getByText("原助理：资料助手")).toBeTruthy();
  expect(page.queryByText("岗位已暂停")).toBeNull();
  fireEvent.click(page.getByRole("button", { name: /已暂停的小 bot 计划/ }));
  expect(page.getByText("岗位已暂停")).toBeTruthy();
  const owned = page.container.querySelector<HTMLElement>('[data-zbot-plan="owned"]')!;
  expect(within(owned).getByRole("switch").hasAttribute("disabled")).toBe(true);
  expect(owned.textContent).toContain("资料助手");
  fireEvent.click(
    within(page.container.querySelector<HTMLElement>('[data-zbot-plan="reassigned"]')!).getByRole(
      "switch",
    ),
  );
  expect(services.zbotDesktopService.companions).toHaveBeenCalledWith({
    kind: "plan",
    plan: "reassigned",
    enabled: true,
  });
});

it("英文设置页显示 Host 返回的名额错误及处理方式", async () => {
  services.zbotDesktopService.companions.mockRejectedValueOnce(
    Object.assign(new Error("最多可创建 10 个小 bot。"), { code: "zbot.settings.error.capacity" }),
  );
  const page = render(
    <ZCodeIntlProvider initialLocale="en-US">
      <ZbotCompanionSettings />
    </ZCodeIntlProvider>,
  );
  expect(await page.findByText("You can create up to 10 companion bots.")).toBeTruthy();
});

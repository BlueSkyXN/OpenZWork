// @vitest-environment jsdom
// OZ-F015：助理的 SOUL.md 编辑（docs/specs/zbot-openzwork.md「soul 与记忆」，验收 ZB-06）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { IZbotService, ZbotSoul } from "@zcode/services";
import { toast } from "@/components/ui/toast.js";
import { ZbotSoulForm } from "@/zbot-openzwork/ZbotSoulForm.js";

vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function service(initial: ZbotSoul, saveSoul: IZbotService["saveSoul"]) {
  return {
    getSoul: vi.fn(async () => initial),
    saveSoul: vi.fn(saveSoul),
  } as unknown as IZbotService;
}

const content = () => screen.getByTestId("zbot-soul-content") as HTMLTextAreaElement;

it("载入 SOUL.md，按读取时的修订号保存", async () => {
  const zbot = service({ name: "", content: "# Zbot\n", revision: "r1" }, async (input) => ({
    status: "saved",
    soul: { name: "", content: input.content, revision: "r2" },
  }));
  render(createElement(ZbotSoulForm, { service: zbot }));
  await waitFor(() => expect(content().value).toBe("# Zbot\n"));
  fireEvent.change(content(), { target: { value: "# Zbot\n\n- 怎么称呼使用者：老板\n" } });
  fireEvent.click(screen.getByTestId("zbot-soul-save"));
  await waitFor(() =>
    expect(zbot.saveSoul).toHaveBeenCalledWith({
      assistantId: "core",
      content: "# Zbot\n\n- 怎么称呼使用者：老板\n",
      revision: "r1",
    }),
  );
  await waitFor(() => expect(toast).toHaveBeenCalledWith("zbot.soul.saved", expect.anything()));
});

it("助理刚改过时载入最新内容并提示，不覆盖；小 bot 的名字一起保存", async () => {
  const latest: ZbotSoul = { name: "资料", content: "# 资料\n\n整理行业动态\n", revision: "r9" };
  const zbot = service({ name: "资料", content: "# 资料\n", revision: "r1" }, async () => ({
    status: "conflict",
    soul: latest,
  }));
  render(createElement(ZbotSoulForm, { service: zbot, assistantId: "worker" }));
  await waitFor(() => expect(content().value).toBe("# 资料\n"));
  fireEvent.change(content(), { target: { value: "a".repeat(12001) } });
  fireEvent.submit(screen.getByTestId("zbot-soul-form"));
  expect(zbot.saveSoul).not.toHaveBeenCalled();
  fireEvent.change(content(), { target: { value: "旧草稿" } });
  fireEvent.click(screen.getByTestId("zbot-soul-save"));
  await waitFor(() =>
    expect(zbot.saveSoul).toHaveBeenCalledWith({
      assistantId: "worker",
      name: "资料",
      content: "旧草稿",
      revision: "r1",
    }),
  );
  await waitFor(() => expect(content().value).toBe(latest.content));
  expect(toast).toHaveBeenCalledWith("zbot.soul.conflict", expect.anything());
});

it("资料读取失败后可以原地重试，不用空正文覆盖旧文件", async () => {
  const zbot = service({ name: "", content: "旧资料", revision: "r1" }, vi.fn());
  vi.mocked(zbot.getSoul).mockRejectedValueOnce(new Error("unavailable"));
  render(createElement(ZbotSoulForm, { service: zbot }));
  fireEvent.click(await screen.findByRole("button", { name: "common.retry" }));
  await waitFor(() => expect(content().value).toBe("旧资料"));
  expect(zbot.saveSoul).not.toHaveBeenCalled();
});

// @vitest-environment jsdom
// OZ-F015：工作台返工回执与草稿（ZB-44）。
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "@/components/ui/toast.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { IZbotService, ZbotDelegation } from "@/zbot-openzwork/contract.js";
import { ZbotDelegations } from "@/zbot-openzwork/ZbotDelegations.js";

vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const delivery: ZbotDelegation = {
  id: "original",
  assistantId: "core",
  target: { sourceServerId: "local", sessionId: "task", workspacePath: "/project" },
  title: "初版",
  status: "completed",
  kind: "send",
  commandId: "initial",
  createdAt: 1,
};

it("ZB-44 尚未观察到执行时，刷新后仍显示等待确认", () => {
  render(
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ZbotDelegations, {
        service: {} as IZbotService,
        delegations: [{ ...delivery, status: "pending", revisionOf: "first" }],
        onOpenSession: vi.fn(),
        onChanged: vi.fn(),
      }),
    }),
  );
  expect(screen.getByText("等待执行确认")).toBeTruthy();
  expect(screen.queryByText("已提交")).toBeNull();
});

it.each([
  ["accepted", "success", "已提交修改要求。"],
  ["unknown", "info", "正在核对原会话是否收到修改要求，请勿重复提交。"],
  ["rejected", "warning", "原会话没有接受这次修改要求：已归档"],
] as const)("ZB-44 返工回执 %s 时的提示和草稿", async (admission, variant, message) => {
  const requestRevision = vi
    .fn<IZbotService["requestRevision"]>()
    .mockResolvedValueOnce({ admission, reason: "已归档" })
    .mockResolvedValue({ admission: "accepted" });
  const onChanged = vi.fn(async () => {});
  render(
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ZbotDelegations, {
        service: { requestRevision } as unknown as IZbotService,
        delegations: [delivery],
        onOpenSession: vi.fn(),
        onChanged,
      }),
    }),
  );
  fireEvent.click(screen.getByText("初版"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "补一份验收记录" } });
  fireEvent.click(screen.getByRole("button", { name: "要求修改" }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith(message, { variant }));
  expect(toast).toHaveBeenCalledTimes(1);
  expect(requestRevision).toHaveBeenCalledTimes(1);
  expect(requestRevision).toHaveBeenCalledWith({
    delegationId: delivery.id,
    text: "补一份验收记录",
    requestId: expect.any(String),
  });
  if (admission === "rejected") {
    expect(screen.getByRole("textbox")).toHaveProperty("value", "补一份验收记录");
    expect(onChanged).not.toHaveBeenCalled();
    const original = requestRevision.mock.calls[0]![0];
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "只核对交付文件" } });
    expect(requestRevision).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "要求修改" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(requestRevision).toHaveBeenCalledTimes(2);
    expect(requestRevision.mock.calls[1]![0]).toEqual({
      delegationId: original.delegationId,
      requestId: expect.any(String),
      text: "只核对交付文件",
    });
    expect(requestRevision.mock.calls[1]![0].requestId).not.toBe(original.requestId);
  } else {
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  }
});

it.each(["回执丢失", "本人撤回"])("ZB-44 %s 时不换号重投", async (scenario) => {
  const requestRevision = vi.fn<IZbotService["requestRevision"]>();
  if (scenario === "回执丢失") requestRevision.mockRejectedValueOnce(new Error("offline"));
  else
    requestRevision.mockResolvedValueOnce({
      admission: "rejected",
      reason: "fault.command.inputCancelled",
    });
  requestRevision.mockResolvedValue({ admission: "unknown" });
  const onChanged = vi.fn(async () => {});
  render(
    createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN",
      children: createElement(ZbotDelegations, {
        service: { requestRevision } as unknown as IZbotService,
        delegations: [delivery],
        onOpenSession: vi.fn(),
        onChanged,
      }),
    }),
  );
  fireEvent.click(screen.getByText("初版"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "核对交付" } });
  const submit = screen.getByRole("button", { name: "要求修改" });
  fireEvent.click(submit);
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(requestRevision).toHaveBeenCalledTimes(1);
  expect(onChanged).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(requestRevision.mock.calls[1]).toEqual(requestRevision.mock.calls[0]);
});

it.each(["冲突", "原回执重放", "提交时编辑"] as const)(
  "ZB-44 %s 时保留 B，核实 A 后由本人单独提交新稿",
  async (scenario) => {
    const first = Promise.withResolvers<Awaited<ReturnType<IZbotService["requestRevision"]>>>();
    const requestRevision = vi
      .fn<IZbotService["requestRevision"]>()
      .mockReturnValueOnce(first.promise);
    if (scenario !== "提交时编辑")
      requestRevision.mockResolvedValueOnce({
        admission: scenario === "冲突" ? "unknown" : "accepted",
        reason: scenario === "冲突" ? "proto.commandConflict" : "duplicate",
        delegationId: "old",
      });
    requestRevision.mockResolvedValue({ admission: "accepted", delegationId: "new" });
    const onChanged = vi.fn(async () => {});
    const service = { requestRevision } as unknown as IZbotService;
    const view = (status: ZbotDelegation["status"]) =>
      createElement(ZCodeIntlProvider, {
        initialLocale: "zh-CN",
        children: createElement(ZbotDelegations, {
          service,
          delegations: [
            delivery,
            { ...delivery, id: "old", revisionOf: delivery.id, title: "已送达", status },
          ],
          onOpenSession: vi.fn(),
          onChanged,
        }),
      });
    const { rerender } = render(view("pending"));
    fireEvent.click(screen.getByText("初版"));
    const edit = (value: string) =>
      fireEvent.change(screen.getByRole("textbox"), { target: { value } });
    const submit = () => fireEvent.click(screen.getByRole("button", { name: "要求修改" }));
    edit("核对文件\n要求 A");
    submit();
    if (scenario === "提交时编辑") {
      edit("核对文件\n要求 B");
      await act(async () => first.resolve({ admission: "accepted", delegationId: "old" }));
    } else {
      await act(async () => first.reject(new Error("reply lost")));
      edit("核对文件\n要求 B");
      submit();
    }
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("textbox")).toHaveProperty("value", "核对文件\n要求 B");
    const before = scenario === "提交时编辑" ? 1 : 2;
    expect(requestRevision).toHaveBeenCalledTimes(before);
    const originalId = requestRevision.mock.calls[0]![0].requestId;
    expect(requestRevision.mock.calls[before - 1]![0].requestId).toBe(originalId);
    if (scenario === "冲突") {
      fireEvent.click(screen.getByRole("button", { name: "刷新工作台" }));
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
      expect(requestRevision).toHaveBeenCalledTimes(before);
      expect(screen.queryByRole("button", { name: "单独提交新稿" })).toBeNull();
      rerender(view("completed"));
    }
    const sendNew = screen.getByRole("button", { name: "单独提交新稿" });
    expect(requestRevision).toHaveBeenCalledTimes(before);
    fireEvent.click(sendNew);
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(requestRevision).toHaveBeenCalledTimes(before + 1);
    expect(requestRevision.mock.calls[before]![0]).toEqual({
      delegationId: delivery.id,
      text: "核对文件\n要求 B",
      requestId: expect.any(String),
    });
    expect(requestRevision.mock.calls[before]![0].requestId).not.toBe(originalId);
  },
);

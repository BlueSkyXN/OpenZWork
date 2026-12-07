// @vitest-environment jsdom
// OZ-F015：Zbot 面板的「模型」栏（docs/specs/zbot-openzwork.md「助理的模型」）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { IZbotService, ZbotModelSettings } from "@zcode/services";
import { encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { ZbotModelForm } from "@/zbot-openzwork/ZbotModelForm.js";

vi.mock("@/hooks/useModelSelectionView.js", () => ({
  useModelSelectionServiceView: () => ({
    state: {
      status: "ready",
      view: {
        providers: [
          {
            providerId: "p",
            models: [
              {
                modelId: "fast",
                config: { optionSpecs: { reasoningLevel: { values: ["low", "high"] } } },
              },
            ],
          },
        ],
      },
    },
  }),
}));
vi.mock("@/lib/modelSelectionGroups.js", () => ({
  buildRegistryModelSelectGroups: () => [],
  resolveModelDisplayName: () => null,
}));
vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("@/ModelConfigSelect.js", () => ({
  ModelConfigSelect: (props: {
    triggerLabel: string;
    onValueChange(value: string): void;
    footerActions: Array<{ key: string; label: string; onSelect(): void }>;
  }) =>
    createElement(
      "div",
      null,
      createElement("span", null, props.triggerLabel),
      createElement(
        "button",
        { onClick: () => props.onValueChange(encodeCustomModelValue("p", "fast")) },
        "pick-fast",
      ),
      ...props.footerActions.map((action) =>
        createElement(
          "button",
          { key: action.key, onClick: action.onSelect },
          `footer:${action.label}`,
        ),
      ),
    ),
}));
vi.mock("@/components/ui/select.js", () => ({
  Select: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: () => null,
}));

afterEach(() => cleanup());

const DEFAULTS: ZbotModelSettings = {
  chat: { mode: "inherit-default" },
  memory: { mode: "inherit-global" },
  compaction: { mode: "inherit-global" },
};

function service() {
  const saveModelSettings = vi.fn(async (input: { settings: ZbotModelSettings }) => input.settings);
  return {
    saveModelSettings,
    service: {
      getModelSettings: vi.fn(async () => DEFAULTS),
      saveModelSettings,
    } as unknown as IZbotService,
  };
}

it("三项分别显示继承来源；选对话模型时带默认档位保存，后台模型可改为使用对话模型", async () => {
  const { service: zbot, saveModelSettings } = service();
  render(createElement(ZbotModelForm, { service: zbot, modelSelectionService: undefined }));
  const chat = await screen.findByLabelText("zbot.models.chat");
  expect(chat.textContent).toContain("zbot.models.inheritDefault");
  const memory = screen.getByLabelText("zbot.models.memory");
  expect(memory.textContent).toContain("zbot.models.inheritGlobal");
  expect(memory.textContent).toContain("footer:zbot.models.useChat");

  fireEvent.click(chat.querySelector("button")!);
  await waitFor(() =>
    expect(saveModelSettings).toHaveBeenLastCalledWith({
      assistantId: "core",
      settings: {
        ...DEFAULTS,
        chat: {
          mode: "custom",
          selection: { providerId: "p", modelId: "fast", options: { reasoningLevel: "high" } },
        },
      },
    }),
  );

  const compaction = screen.getByLabelText("zbot.models.compaction");
  const useChat = [...compaction.querySelectorAll("button")].find(
    (button) => button.textContent === "footer:zbot.models.useChat",
  )!;
  fireEvent.click(useChat);
  await waitFor(() =>
    expect(saveModelSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ compaction: { mode: "chat" } }),
      }),
    ),
  );
});

// @vitest-environment jsdom
// OZ-F016：设置页的后台记忆与上下文压缩模型（docs/specs/auxiliary-models-openzwork.md）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AuxiliaryModelSettings } from "@/auxiliary-models-openzwork/index.js";
import { encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  update: vi.fn(async () => undefined),
  refresh: vi.fn(async () => undefined),
}));

vi.mock("@/hooks/useSettingService.js", () => ({
  useSettings: () => ({ settings: state.settings, refresh: state.refresh }),
  updateSettingsAndRefreshSnapshot: state.update,
}));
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
vi.mock("@/settings/SettingsPageParts.js", () => ({
  SettingsGroupCard: ({ children }: { children: ReactNode }) =>
    createElement("div", null, children),
  SettingsRow: ({ label, control }: { label: string; control: ReactNode }) =>
    createElement("section", { "aria-label": label }, control),
}));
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
  Select: (props: { value?: string; onValueChange(value: string): void; children: ReactNode }) =>
    createElement(
      "select",
      {
        "aria-label": "reasoning",
        value: props.value ?? "",
        onChange: (event: { target: { value: string } }) => props.onValueChange(event.target.value),
      },
      createElement("option", { value: "" }, ""),
      props.children,
    ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) =>
    createElement("option", { value }, children),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.settings = {};
});

const services = { settingService: {}, modelSelectionService: {} } as never;

it("未设置时显示继承会话模型；选模型时带上默认思考强度保存", async () => {
  render(createElement(AuxiliaryModelSettings, { services }));
  const memory = screen.getByLabelText("auxiliaryModels.memory");
  expect(memory.textContent).toContain("auxiliaryModels.inheritSession");
  fireEvent.click(memory.querySelector("button")!);
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith({
      settingService: {},
      patch: {
        memoryModelSelection: {
          providerId: "p",
          modelId: "fast",
          options: { reasoningLevel: "high" },
        },
      },
    }),
  );
});

it("改思考强度与改回继承分别保存", async () => {
  state.settings = {
    compactionModelSelection: {
      providerId: "p",
      modelId: "fast",
      options: { reasoningLevel: "high" },
    },
  };
  render(createElement(AuxiliaryModelSettings, { services }));
  const compaction = screen.getByLabelText("auxiliaryModels.compaction");
  // 档位用输入框同一张词条表显示，不显示原始值。
  expect(compaction.querySelector("select")!.textContent).toContain(
    "chat.toolbar.thoughtLevel.value.high",
  );
  fireEvent.change(compaction.querySelector("select")!, { target: { value: "low" } });
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: {
          compactionModelSelection: {
            providerId: "p",
            modelId: "fast",
            options: { reasoningLevel: "low" },
          },
        },
      }),
    ),
  );
  fireEvent.click(screen.getAllByText("footer:auxiliaryModels.inheritSession")[1]!);
  await waitFor(() =>
    expect(state.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ patch: { compactionModelSelection: null } }),
    ),
  );
});

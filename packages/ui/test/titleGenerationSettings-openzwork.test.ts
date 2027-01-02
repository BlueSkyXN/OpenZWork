// @vitest-environment jsdom
// OZ-F020：设置页的会话标题策略与生成模型（docs/specs/session-title-generation-openzwork.md）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TitleGenerationSettings } from "@/auxiliary-models-openzwork/index.js";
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
        value: props.value ?? "",
        onChange: (event: { target: { value: string } }) => props.onValueChange(event.target.value),
      },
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

it("默认自动生成并继承会话模型；可改策略和自定义模型", async () => {
  render(createElement(TitleGenerationSettings, { services }));
  const strategy = screen.getByLabelText("sessionTitle.strategy").querySelector("select")!;
  expect(strategy.value).toBe("auto");
  fireEvent.change(strategy, { target: { value: "first_input" } });
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith({
      settingService: {},
      patch: { titleGenerationStrategy: "first_input" },
    }),
  );

  const model = screen.getByLabelText("sessionTitle.model");
  expect(model.textContent).toContain("auxiliaryModels.inheritSession");
  fireEvent.click(model.querySelector("button")!);
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith({
      settingService: {},
      patch: {
        titleModelSelection: {
          providerId: "p",
          modelId: "fast",
          options: { reasoningLevel: "high" },
        },
      },
    }),
  );
});

it("关闭自动命名并改回继承分别保存", async () => {
  state.settings = {
    titleGenerationStrategy: "off",
    titleModelSelection: {
      providerId: "p",
      modelId: "fast",
      options: { reasoningLevel: "high" },
    },
  };
  render(createElement(TitleGenerationSettings, { services }));
  fireEvent.change(screen.getByLabelText("sessionTitle.strategy").querySelector("select")!, {
    target: { value: "auto" },
  });
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith({
      settingService: {},
      patch: { titleGenerationStrategy: "auto" },
    }),
  );
  fireEvent.click(screen.getByText("footer:auxiliaryModels.inheritSession"));
  await waitFor(() =>
    expect(state.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ patch: { titleModelSelection: null } }),
    ),
  );
});

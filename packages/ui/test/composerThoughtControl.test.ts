// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ModelSelectionView } from "@zcode/provider";
import { completeModelConfigDataSchema } from "@zcode/shared/model-config";
import {
  TID_CHAT_MODEL_SELECT_TRIGGER,
  TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER,
} from "@zcode/shared/test-ids";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { TabStoreProvider } from "@/store/TabStoreProvider.js";
import { V4ComposerModelControls } from "@/v4/composer/V4ComposerToolbar.js";
import { smartDraftModel } from "./providerModelSmartDraftFixture.js";

vi.mock("@/hooks/useSettingService.js", () => ({ useSettings: () => ({ settings: {} }) }));

const providerId = "personal";
const modelId = "deepseek-v4-flash";
const view: ModelSelectionView = {
  revision: 1,
  providers: [
    {
      providerId,
      config: { api: { type: "openai-chat-completions" } },
      models: [
        {
          modelId,
          config: completeModelConfigDataSchema.parse({
            ...smartDraftModel().config,
            enabled: true,
          }),
        },
      ],
    },
  ],
};

it.each([null, "existing-session"])(
  "普通输入框只在模型按钮上显示 High（sessionId=%s）",
  (sessionId) => {
    const controls = createElement(V4ComposerModelControls, {
      workspacePath: "/project",
      sessionId,
      draftMode: sessionId === null,
      phase: null,
      usage: null,
      modelSelectionView: view,
      modelSelectionState: { status: "ready", view },
      draftConfig: {
        mode: "build",
        modelSelection: { providerId, modelId, options: { reasoningLevel: "high" } },
      },
      disabled: false,
      activeConfigPicker: null,
      onConfigPickerOpenChange: vi.fn(),
      onSelectModel: vi.fn(),
      onSelectThought: vi.fn(),
      onSwitchMode: vi.fn(),
    });
    const toolbar = document.createElement("div");
    toolbar.innerHTML = renderToStaticMarkup(
      createElement(ZCodeIntlProvider, {
        initialLocale: "en-US",
        children: createElement(TabStoreProvider, {
          children: createElement(TooltipProvider, {}, controls),
        }),
      }),
    );
    const model = toolbar.querySelector(`[data-testid="${TID_CHAT_MODEL_SELECT_TRIGGER}"]`);
    expect(model?.querySelector("[data-composer-thought-label]")?.textContent).toBe("High");
    expect(
      toolbar.querySelector(`[data-testid="${TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER}"]`),
    ).toBeNull();
  },
);

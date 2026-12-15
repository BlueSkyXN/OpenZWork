// @vitest-environment jsdom
import { createElement } from "react";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { ProviderModelsSection } from "@/settings/model-provider-section/ProviderCardSections.js";
import { TID_MODEL_PROVIDER_ADD_MODEL_BUTTON } from "@zcode/shared/test-ids";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useProviderModelDiscovery } from "@/hooks/useProviderModelDiscovery.js";
const service = vi.hoisted(() => ({ discoverModels: vi.fn(), resolveModelConfig: vi.fn() }));
vi.mock("@/hooks/useServices.js", () => ({
  useServices: () => ({ providerSettingsService: service }),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it("switching Provider and closing reject late discovery results", async () => {
  let settleA!: (result: unknown) => void;
  service.discoverModels.mockImplementation((id: string) =>
    id === "a"
      ? new Promise((resolve) => {
          settleA = resolve;
        })
      : Promise.resolve({
          ok: true,
          models: [{ modelId: "b-model", configComplete: true }],
          truncated: false,
        }),
  );
  const view = renderHook(({ id, open }) => useProviderModelDiscovery(id, open), {
    initialProps: { id: "a", open: false },
  });
  expect(service.discoverModels).not.toHaveBeenCalled();
  view.rerender({ id: "a", open: true });
  view.rerender({ id: "b", open: true });
  await waitFor(() => expect(view.result.current.result?.ok).toBe(true));
  await act(async () => settleA({ ok: true, models: [{ modelId: "a-model" }], truncated: false }));
  expect(JSON.stringify(view.result.current.result)).toContain("b-model");
  expect(JSON.stringify(view.result.current.result)).not.toContain("a-model");
  view.rerender({ id: "b", open: false });
  expect(view.result.current.result).toBeNull();
});

it("MD05 仅支持的协议展示目录入口，切换协议不影响手动添加", () => {
  const card = (apiFormat: "google-interactions" | "google-generative-ai" | "anthropic-messages") =>
    createElement(ZCodeIntlProvider, {
      initialLocale: "en-US",
      children: createElement(ProviderModelsSection, {
        apiFormat,
        providerId: "fixture",
        models: [],
        onModelCommit: vi.fn(),
        onAddModel: vi.fn(),
        onDeleteModel: vi.fn(),
      }),
    });
  const view = render(card("google-generative-ai"));
  expect(view.queryByTestId("provider-model-discovery-open")).toBeNull();
  expect(view.getByTestId(TID_MODEL_PROVIDER_ADD_MODEL_BUTTON)).toBeTruthy();
  view.rerender(card("google-interactions"));
  expect(view.queryByTestId("provider-model-discovery-open")).toBeNull();
  view.rerender(card("anthropic-messages"));
  expect(view.getByTestId("provider-model-discovery-open")).toBeTruthy();
});

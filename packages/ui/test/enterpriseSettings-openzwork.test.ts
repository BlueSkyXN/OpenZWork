// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { EnterpriseSettings, availableUpdates } from "@/enterprise-openzwork/index.js";
import type { EnterpriseSyncState, IEnterpriseSyncService } from "@zcode/services";

const mocks = vi.hoisted(() => ({ openExternal: vi.fn(), providers: { state: { status: "loading" }, reload: vi.fn() } }));
vi.mock("@/hooks/usePlatform.js", () => ({ usePlatform: () => ({ openExternal: mocks.openExternal }) }));
vi.mock("@/hooks/useServices.js", () => ({ useServices: () => ({}) }));
vi.mock("@/hooks/useProviderSettingsView.js", () => ({ useProviderSettingsServiceView: () => mocks.providers }));
vi.mock("@/i18n/IntlProvider.js", () => ({ useZCodeIntl: () => ({ intl: { formatMessage: ({id}: {id: string}) => id } }) }));
afterEach(() => cleanup());

const initial: EnterpriseSyncState = {
  enabled: false, reportEnabled: false, hasToken: false, categoryErrors: {},
  osPlatform: "darwin", osArch: "arm64", appVersion: "4.2.0+openzwork.9",
};
const connected: EnterpriseSyncState = {
  ...initial, enabled: true, url: "https://example.org/manifest",
  current: { id: "a", name: "Example Enterprise", revision: "2", resources: {}, syncInterval: 900, canReport: true, canContribute: true,
    installedSkills: [], enabledAgentIds: [], enabledCommandIds: [], enabledMcpIds: [] },
};

it("只在明确连接时启动，刷新错误不清空目录，退出需要确认", async () => {
  const service = {
    getState: vi.fn().mockResolvedValue(initial), connect: vi.fn().mockResolvedValue(connected),
    sync: vi.fn().mockRejectedValue(new Error("enterprise.network")),
    disconnect: vi.fn().mockResolvedValue(initial), setReporting:vi.fn(),install:vi.fn(),
    contribute:vi.fn(),setMcpEnabled:vi.fn(),setTextResourceEnabled:vi.fn(),
  } satisfies IEnterpriseSyncService;
  render(createElement(EnterpriseSettings, { service }));
  const url = await screen.findByTestId("enterprise-url");
  expect(service.connect).not.toHaveBeenCalled();
  fireEvent.change(url, { target: { value: connected.url } });
  fireEvent.click(screen.getByTestId("enterprise-connect"));
  await screen.findByText("Example Enterprise");
  expect(service.connect).toHaveBeenCalledWith({url:connected.url, reportEnabled:false});
  fireEvent.click(screen.getByTestId("enterprise-sync"));
  await screen.findByRole("alert");
  expect(screen.getByText("Example Enterprise")).toBeDefined();
  fireEvent.click(screen.getByTestId("enterprise-disconnect"));
  expect(service.disconnect).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByTestId("enterprise-confirm-disconnect"));
  await waitFor(() => expect(service.disconnect).toHaveBeenCalledOnce());
  await screen.findByTestId("enterprise-url");
});

it("只选择同一渠道和本机架构的更高版本，按数字比较 OpenZWork 修订号", () => {
  const update = {id:"mac",product:"desktop",version:"4.2.0+openzwork.10",platform:"darwin",arch:"arm64",downloadUrl:"https://example.org/m.dmg"} as const;
  const resources = {updates:{revision:"1",items:[update,{...update,id:"older",version:"4.2.0+openzwork.8"},{...update,id:"arch",arch:"x64" as const},{...update,id:"beta",channel:"beta"},{...update,id:"unknown",version:"nightly"}]}};
  expect(availableUpdates(initial,resources).map(item=>item.id)).toEqual(["mac"]);
  expect(availableUpdates(initial,{...resources,settings:{revision:"1",items:[{id:"updates.channel",value:"beta"}]}}).map(item=>item.id)).toEqual(["beta"]);
  expect(availableUpdates({...initial,appVersion:update.version},resources)).toEqual([]);
});

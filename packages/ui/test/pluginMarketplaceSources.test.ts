// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IServiceAccessor } from "@zcode/services";
import {
  OPENZWORK_DATA_DIR_NAME,
  RECOMMENDED_PLUGIN_MARKETPLACES,
  pluginMarketplaceSourceKey,
  type ZCodePluginMarketplaceSummary,
} from "@zcode/shared";
import { createMarketplacePluginDataSyncService } from "../src/data-sync/app/marketplacePluginSync.js";
import {
  marketplacePluginKey,
  marketplaceSyncOrigin,
} from "../src/data-sync/domain/marketplacePlugins.js";
import {
  marketplaceSourceLocation,
  resolveMarketplaceDisplayName,
} from "../src/settings/pluginSourceLabel.js";

import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { PluginStoreSourcesDialog } from "../src/settings/PluginStoreSourcesDialog.js";

afterEach(cleanup);

const homeDir = "/test-home";
function market(id: string, url: string): ZCodePluginMarketplaceSummary {
  return { id, name: "team", source: { source: "url", url }, pluginCount: 1 };
}

describe("用户选择的市场来源", () => {
  it("推荐项仅在用户勾选时启用，取消勾选使用已登记的本地 ID", () => {
    const preset = RECOMMENDED_PLUGIN_MARKETPLACES[0];
    const add = vi.fn();
    const remove = vi.fn();
    const dialog = (marketplaces: ZCodePluginMarketplaceSummary[]) =>
      createElement(ZCodeIntlProvider, {
        initialLocale: "en-US",
        children: createElement(PluginStoreSourcesDialog, {
          open: true,
          onOpenChange: vi.fn(),
          marketplaces,
          activeOperations: [],
          error: null,
          onAddMarketplace: add,
          onRemoveMarketplace: remove,
          onUpdateMarketplace: vi.fn(),
        }),
      });
    const ui = render(dialog([]));
    expect(ui.getByTestId("plugin-store-recommend-zcode").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(ui.getByTestId("plugin-store-recommend-claude").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(add).not.toHaveBeenCalled();
    fireEvent.click(ui.getByTestId("plugin-store-recommend-zcode"));
    expect(add).toHaveBeenCalledExactlyOnceWith(preset.source);
    ui.rerender(dialog([market("zcode-local-id", preset.source)]));
    expect(ui.getByTestId("plugin-store-recommend-zcode").getAttribute("aria-checked")).toBe(
      "true",
    );
    fireEvent.click(ui.getByTestId("plugin-store-recommend-zcode"));
    expect(remove).toHaveBeenCalledExactlyOnceWith("zcode-local-id");
  });

  it("同名分组显示各自地址，界面省略认证信息和查询参数", () => {
    const first = market("team", "https://test:example@one.example.test/catalog?key=dummy");
    const second = market("team--mirror", "https://two.example.test/catalog");
    expect(marketplaceSourceLocation(first)).toBe("one.example.test/catalog");
    expect(resolveMarketplaceDisplayName(first.id, [first, second], "Claude Code")).toBe(
      "team · one.example.test/catalog",
    );
    expect(resolveMarketplaceDisplayName(second.id, [first, second], "Claude Code")).toBe(
      "team · two.example.test/catalog",
    );
  });

  it("两端按来源比较同名插件，内容不同的受管镜像仍指向原来源", () => {
    const source = { source: "directory", path: "/team/plugins" };
    const original = { id: "team", name: "team", source, pluginCount: 1 };
    const origin = pluginMarketplaceSourceKey(source);
    const base = `${homeDir}/${OPENZWORK_DATA_DIR_NAME}/plugins/marketplace-sources`;
    const mirror = (snapshot: string) => ({
      ...original,
      id: "team--mirror",
      source: { source: "directory", path: `${base}/sync-${origin}-${snapshot}` },
    });
    const key = marketplacePluginKey("hello@team", original, homeDir);
    expect(marketplacePluginKey("hello@team--mirror", mirror("0123456789ab"), homeDir)).toBe(key);
    expect(marketplacePluginKey("hello@team--mirror", mirror("0123456789cd"), homeDir)).toBe(key);
    expect(
      marketplacePluginKey(
        "hello@team",
        market("team", "https://two.example.test/catalog"),
        homeDir,
      ),
    ).not.toBe(key);
  });

  it("同步安装采用目标端的来源 ID；未启用的推荐市场须在目标端选择", async () => {
    const target = market("local-mirror", "https://two.example.test/catalog");
    const unrelated = market("team", "https://one.example.test/catalog");
    const installPlugin = vi.fn(async () => ({
      diagnostics: [],
      installedPlugins: [{ id: "hello@local-mirror", enabled: true }],
    }));
    const addPluginMarketplace = vi.fn();
    const services = {
      systemService: { info: async () => ({ homedir: homeDir }) },
      pluginManagementService: {
        getPluginsOverview: async () => ({
          marketplaces: [unrelated, target],
          availablePlugins: [{ id: "hello@local-mirror" }],
          installedPlugins: [],
        }),
        installPlugin,
        addPluginMarketplace,
      },
    } as unknown as IServiceAccessor;
    const sync = createMarketplacePluginDataSyncService(services);
    const item = {
      key: "row",
      marketplace: "team",
      pluginId: "hello@team",
      pluginName: "hello",
      origin: marketplaceSyncOrigin(target, homeDir),
      enabled: true,
      options: {},
    };
    const selected = [{ key: "row", mode: "createOnly" as const }];
    const applied = await sync.importSyncItems({
      items: selected,
      payload: {
        items: [item],
        sources: { team: { kind: "network", input: String(target.source.url) } },
      },
    });
    expect(applied.results[0]?.status).toBe("created");
    expect(installPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ marketplace: "local-mirror" }),
    );
    const unavailable = await sync.importSyncItems({
      items: selected,
      payload: {
        items: [{ ...item, origin: "unconfigured" }],
        sources: { team: { kind: "optional", input: "anthropics/claude-plugins-official" } },
      },
    });
    expect(unavailable.results[0]).toMatchObject({ status: "failed" });
    expect(installPlugin).toHaveBeenCalledTimes(1);
    expect(addPluginMarketplace).not.toHaveBeenCalled();
  });
});

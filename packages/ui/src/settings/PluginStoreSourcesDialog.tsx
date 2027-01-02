import { AlertTriangle, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import type { ZCodePluginMarketplaceSummary } from "@zcode/shared";
import { RECOMMENDED_PLUGIN_MARKETPLACES, recommendedPluginMarketplace } from "@zcode/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { distinguishMarketplaceSource, resolveMarketplaceDisplayName } from "@/settings/pluginSourceLabel.js";
import { sortMarketplaceSources } from "@/settings/pluginStoreListing.js";

export function PluginStoreSourceRefreshFailure({
  failure,
}: {
  failure: NonNullable<ZCodePluginMarketplaceSummary["refreshFailure"]>;
}) {
  const { intl, locale } = useZCodeIntl();
  return (
    <div
      className="mt-1 flex min-w-0 items-start gap-1 text-ui-base text-destructive"
      data-testid="plugin-store-source-refresh-failure"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        {intl.formatMessage(
          { id: "settings.plugins.store.sources.refreshFailed" },
          { time: formatSourceTime(failure.failedAt, locale) },
        )}
        {`: ${failure.message}`}
      </span>
    </div>
  );
}

/** 顶栏店铺图标 → 市场源管理：列出已登记市场，支持刷新与移除（新增走 New 按钮）。 */
export function PluginStoreSourcesDialog({
  open,
  onOpenChange,
  marketplaces,
  onAddMarketplace,
  onUpdateMarketplace,
  error,
  onRemoveMarketplace,
  activeOperations,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  marketplaces: ZCodePluginMarketplaceSummary[];
  onAddMarketplace: (source: string) => void;
  error: string | null;
  onUpdateMarketplace: (marketplace: string) => void;
  onRemoveMarketplace: (marketplace: string) => void;
  activeOperations: ReadonlyArray<{ id: string }>;
}) {
  const { intl, locale } = useZCodeIntl();
  const claudeCodePlugins = intl.formatMessage({
    id: "settings.plugins.marketplace.claudeCodePlugins",
  });
  const sortedMarketplaces = sortMarketplaceSources(marketplaces, locale);
  const presetMarketplaces = sortedMarketplaces.filter((marketplace) =>
    Boolean(recommendedPluginMarketplace(marketplace.source)),
  );
  const customMarketplaces = sortedMarketplaces.filter(
    (marketplace) => !recommendedPluginMarketplace(marketplace.source),
  );
  const inactivePresets = RECOMMENDED_PLUGIN_MARKETPLACES.filter((preset) =>
    !marketplaces.some((market) => recommendedPluginMarketplace(market.source)?.key === preset.key),
  );
  const hasPresets = inactivePresets.length > 0 || presetMarketplaces.length > 0;
  const renderMarketplaceRow = (marketplace: ZCodePluginMarketplaceSummary) => {
    const preset = recommendedPluginMarketplace(marketplace.source);
    const updating = activeOperations.some(
      (operation) => operation.id === `marketplace:update:${marketplace.id}`,
    );
    const removing = activeOperations.some(
      (operation) => operation.id === `marketplace:remove:${marketplace.id}`,
    );
    return (
      <div
        key={marketplace.id}
        data-testid="plugin-store-source-row"
        data-marketplace-id={marketplace.id}
        className="flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-hover"
      >
        {preset && (
          <Checkbox
            checked
            aria-label={preset.label}
            data-testid={`plugin-store-recommend-${preset.key}`}
            disabled={removing || updating}
            onCheckedChange={() => onRemoveMarketplace(marketplace.id)}
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-ui-base font-medium text-foreground">
              {resolveMarketplaceDisplayName(marketplace.id, [marketplace], claudeCodePlugins)}
            </span>
          </div>
          <div className="truncate font-mono text-ui-sm text-foreground-subtle">
            {distinguishMarketplaceSource(marketplace, marketplaces)}
          </div>
          <div className="mt-0.5 truncate text-ui-sm text-foreground-subtle tabular-nums">
            {intl.formatMessage(
              { id: "settings.plugins.store.sources.pluginCount" },
              { count: String(marketplace.pluginCount) },
            )}
            {marketplace.lastUpdated
              ? ` · ${intl.formatMessage(
                  { id: "settings.plugins.store.sources.lastUpdated" },
                  { time: formatSourceTime(marketplace.lastUpdated, locale) },
                )}`
              : ""}
          </div>
          {marketplace.refreshFailure ? (
            <PluginStoreSourceRefreshFailure failure={marketplace.refreshFailure} />
          ) : null}
        </div>
        <Button
          type="button"
          data-testid="plugin-store-source-update"
          data-marketplace-id={marketplace.id}
          variant="ghost"
          size="icon-lg"
          aria-label={intl.formatMessage({
            id: "settings.plugins.store.sources.update",
          })}
          disabled={updating}
          onClick={() => onUpdateMarketplace(marketplace.id)}
        >
          <RefreshCw
            className={updating ? "size-3.5 animate-spin" : "size-3.5"}
            aria-hidden="true"
          />
        </Button>
        {!preset ? (
          <Button
            type="button"
            data-testid="plugin-store-source-remove"
            data-marketplace-id={marketplace.id}
            variant="ghost"
            size="icon-lg"
            className="text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
            aria-label={intl.formatMessage({
              id: "settings.plugins.store.sources.remove",
            })}
            disabled={removing}
            onClick={() => onRemoveMarketplace(marketplace.id)}
          >
            {removing ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Trash2 className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        ) : null}
      </div>
    );
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[min(480px,calc(100vw-2rem))] max-w-none"
        data-testid="plugin-store-sources-dialog"
      >
        <DialogTitle className="pr-7 text-ui-lg font-medium text-foreground">
          {intl.formatMessage({ id: "settings.plugins.store.sources.title" })}
        </DialogTitle>
        <div className="max-h-[min(420px,60vh)] space-y-1 overflow-y-auto">
          {error && (
            <p
              role="alert"
              className="break-words rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
            >
              {error}
            </p>
          )}
          {/* 修复原因：推荐预设行带复选框而自定义市场行不带，分组隔离并用分隔线衔接可避免左侧文字基准错位。 */}
          {inactivePresets.map((preset) => {
            const pending = activeOperations.some((operation) => operation.id === `marketplace:add:${preset.source}`);
            return (
              <label key={preset.key} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-hover">
                <Checkbox
                  checked={false}
                  data-testid={`plugin-store-recommend-${preset.key}`}
                  disabled={pending}
                  onCheckedChange={(checked) => {
                    if (checked) onAddMarketplace(preset.source);
                  }}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-base font-medium text-foreground">{preset.label}</span>
                  <span className="block truncate font-mono text-ui-sm text-foreground-subtle">{preset.source}</span>
                </span>
                {pending && <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden="true" />}
              </label>
            );
          })}
          {presetMarketplaces.map(renderMarketplaceRow)}
          {hasPresets && customMarketplaces.length > 0 ? (
            <div className="my-1.5 border-t border-border" />
          ) : null}
          {customMarketplaces.map(renderMarketplaceRow)}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// 按界面语言格式化时间（不跟系统语言）
function formatSourceTime(value: string, locale: string): string {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return value;
  return time.toLocaleString(locale);
}

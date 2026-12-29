import { useRef } from "react";
import { tokensPerSecond, type MetricsUsage } from "@zcode/shared/conversation-metrics";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import type { TurnMetricsDetailsProps } from "./contract.js";

export function formatMetricCount(
  value: number | undefined,
  locale: string,
  incomplete = false,
): string {
  return value === undefined || (incomplete && value === 0)
    ? "—"
    : `${incomplete ? "≥" : ""}${new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(value)}`;
}
export function metricTotal(usage: MetricsUsage | undefined): number | undefined {
  return usage ? usage.inputTokens + usage.outputTokens : undefined;
}
export function metricSeconds(value: number | undefined): string {
  return value === undefined ? "—" : `${(value / 1000).toFixed(1)}s`;
}
export function cachePercent(usage: MetricsUsage | undefined): string {
  return usage && usage.inputTokens > 0 && usage.cacheReadTokens !== undefined
    ? `${Math.round((usage.cacheReadTokens / usage.inputTokens) * 100)}%`
    : "—";
}

export function TurnMetricsDetails({ header }: TurnMetricsDetailsProps) {
  const { intl, locale } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `metrics.${key}` });
  const metrics = header.metrics;
  const speed = tokensPerSecond(metrics?.latest);
  const fields = [
    ["turn", formatMetricCount(metricTotal(metrics?.usage), locale)],
    ["input", formatMetricCount(metrics?.usage?.inputTokens, locale)],
    ["output", formatMetricCount(metrics?.usage?.outputTokens, locale)],
    ["cache", cachePercent(metrics?.usage)],
    ["speed", speed === null ? "—" : `${Math.round(speed)} tok/s`],
    ["firstText", metricSeconds(metrics?.latest?.timeToFirstTextMs)],
    ["requests", formatMetricCount(metrics?.requestCount, locale)],
    ["failures", formatMetricCount(metrics?.failureCount, locale)],
    [
      "failedTokens",
      formatMetricCount(
        metrics?.failedUsage
          ? metricTotal(metrics.failedUsage)
          : metrics?.failureCount === 0
            ? 0
            : undefined,
        locale,
      ),
    ],
    ["tools", formatMetricCount(header.toolCallCount, locale)],
    ["toolErrors", formatMetricCount(header.toolErrorCount, locale)],
  ];
  return (
    <div data-testid="conversation-metrics-details" className="space-y-2 text-ui-sm">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 @min-[24rem]/metrics:grid-cols-2">
        {fields.map(([key, value]) => (
          <div
            key={key}
            className="flex min-w-0 items-baseline gap-x-2 @max-[12em]/turn-popover:flex-wrap"
          >
            <dt className="text-foreground-subtle">{t(key!)}</dt>
            <dd className="ml-auto shrink-0 whitespace-nowrap font-mono tabular-nums text-foreground">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {metrics?.unknownUsageCount ? (
        <p className="text-foreground-subtle">
          {intl.formatMessage({ id: "metrics.partial" }, { count: metrics.unknownUsageCount })}
        </p>
      ) : null}
      <p className="text-foreground-subtle">{t("requestScope")}</p>
    </div>
  );
}

export function TurnMetricsAction({ header }: TurnMetricsDetailsProps) {
  const { intl } = useZCodeIntl();
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useRef({
    get contextElement() {
      return trigger.current ?? undefined;
    },
    getBoundingClientRect() {
      const button = trigger.current;
      if (!button) return new DOMRect();
      const rect = button.getBoundingClientRect();
      const view = button.ownerDocument.defaultView?.visualViewport;
      // 旋转或缩小窗口也会让按钮移出可视区。Radix 只横向平移上下展开的弹层，纵向锚点始终按当前视口约束。
      if (view) {
        const maxTop = view.offsetTop + view.height - rect.height;
        rect.y = Math.max(view.offsetTop, Math.min(rect.y, maxTop));
      }
      return rect;
    },
  });
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          size="xs"
          variant="ghost"
          data-testid="conversation-turn-metrics"
        >
          {intl.formatMessage({ id: "metrics.turnDetails" })}
        </Button>
      </PopoverTrigger>
      <PopoverAnchor virtualRef={anchor} />
      {/* 按可用高度滚动。极窄时只让弹层里的标签和值分行，避免大字号把数值挤出右边界。 */}
      <PopoverContent
        align="end"
        collisionPadding={8}
        sticky="always"
        className="@container/turn-popover w-80 max-w-(--radix-popover-content-available-width) max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-y-contain [overflow-wrap:anywhere]"
      >
        <TurnMetricsDetails header={header} />
      </PopoverContent>
    </Popover>
  );
}

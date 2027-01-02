import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { IZbotService, ZbotAutomaticUsage } from "@/zbot-openzwork/contract.js";

export function ZbotAutomaticForm({ service }: { service: IZbotService }) {
  const { intl } = useZCodeIntl();
  const [usage, setUsage] = useState<ZbotAutomaticUsage | null>(null);
  const [limitEdit, setLimitEdit] = useState<string>();
  const [intervalEdit, setIntervalEdit] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      try {
        const next = await service.getAutomaticUsage();
        if (current === revision) {
          setUsage(next);
          setLoadFailed(false);
        }
      } catch (error) {
        if (current === revision) setLoadFailed(true);
        logger.warn("[zbot] automatic usage unavailable", error);
      }
    };
    void refresh();
    const subscription = service.onDidChange(() => void refresh());
    return () => {
      revision++;
      subscription.dispose();
    };
  }, [service, retry]);

  if (!usage)
    return loadFailed ? (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
      >
        <span>{intl.formatMessage({ id: "zbot.error.unavailable" })}</span>
        <Button variant="outline" size="sm" onClick={() => setRetry((count) => count + 1)}>
          {intl.formatMessage({ id: "zbot.auto.retry" })}
        </Button>
      </div>
    ) : null;
  const limitText = limitEdit ?? String(usage.dailyLimit);
  const limit = Number(limitText);
  const intervalText = intervalEdit ?? String(usage.minimumIntervalMinutes);
  const interval = Number(intervalText);
  const limitValid = Number.isSafeInteger(limit) && limit > 0;
  const intervalValid = Number.isInteger(interval) && interval >= 1 && interval <= 200;
  const valid = limitValid && intervalValid;
  const dirty = limit !== usage.dailyLimit || interval !== usage.minimumIntervalMinutes;
  const save = async () => {
    if (!valid || !dirty || saving) return;
    setSaving(true);
    try {
      const next = await service.updateAutomaticSettings({
        ...(limit !== usage.dailyLimit ? { dailyLimit: limit } : {}),
        ...(interval !== usage.minimumIntervalMinutes ? { minimumIntervalMinutes: interval } : {}),
      });
      setUsage(next);
      setLimitEdit(undefined);
      setIntervalEdit(undefined);
    } catch (error) {
      logger.warn("[zbot] automatic settings save failed", error);
      toast(intl.formatMessage({ id: "zbot.models.saveFailed" }), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
        <span>{intl.formatMessage({ id: "zbot.auto.limit" })}</span>
        <Input
          data-testid="zbot-automatic-limit"
          size="lg"
          className="font-mono tabular-nums compact-web:text-mobile-input-safe"
          type="number"
          min={1}
          step={1}
          value={limitText}
          disabled={saving}
          onChange={(event) => setLimitEdit(event.target.value)}
          aria-invalid={!limitValid}
        />
      </label>
      <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
        <span>{intl.formatMessage({ id: "zbot.auto.interval" })}</span>
        <Input
          data-testid="zbot-minimum-interval"
          size="lg"
          className="font-mono tabular-nums compact-web:text-mobile-input-safe"
          type="number"
          min={1}
          max={200}
          step={1}
          value={intervalText}
          disabled={saving}
          aria-invalid={!intervalValid}
          onChange={(event) => setIntervalEdit(event.target.value)}
        />
      </label>
      <div className="space-y-2 rounded-lg bg-surface px-3 py-2.5 text-ui-sm text-foreground-subtle">
        <p className="tabular-nums">
          {intl.formatMessage(
            { id: "zbot.auto.used" },
            { used: usage.used, limit: usage.dailyLimit },
          )}
        </p>
        {usage.skipped.length ? (
          <div className="space-y-1 border-t border-border pt-2">
            <p className="font-medium text-foreground">
              {intl.formatMessage({ id: "zbot.auto.skipped" })}
            </p>
            <ul className="space-y-1">
              {usage.skipped.map((item, index) => (
                <li key={`${item.at}/${index}`} className="break-words">
                  {item.label} · {intl.formatMessage({ id: `zbot.schedule.${item.reason}` })}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <div className="flex justify-end">
        <Button
          size="lg"
          data-testid="zbot-automatic-save"
          disabled={saving || !dirty || !valid}
          onClick={() => void save()}
        >
          {intl.formatMessage({ id: "common.save" })}
        </Button>
      </div>
    </div>
  );
}

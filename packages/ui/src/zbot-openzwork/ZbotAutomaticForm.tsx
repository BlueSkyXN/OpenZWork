import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { IZbotService, ZbotAutomaticUsage } from "@/zbot-openzwork/contract.js";

export function ZbotAutomaticForm({ service }: { service: IZbotService }) {
  const { intl } = useZCodeIntl();
  const [usage, setUsage] = useState<ZbotAutomaticUsage | null>(null);
  const [enabledEdit, setEnabledEdit] = useState<boolean>();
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
      <Button variant="outline" onClick={() => setRetry((count) => count + 1)}>
        {intl.formatMessage({ id: "zbot.auto.retry" })}
      </Button>
    ) : null;
  const enabled = enabledEdit ?? usage.reportsEnabled;
  const limitText = limitEdit ?? String(usage.dailyLimit);
  const limit = Number(limitText);
  const intervalText = intervalEdit ?? String(usage.minimumIntervalMinutes);
  const interval = Number(intervalText);
  const limitValid = Number.isSafeInteger(limit) && limit > 0;
  const intervalValid = Number.isInteger(interval) && interval >= 1 && interval <= 200;
  const valid = limitValid && intervalValid;
  const dirty =
    enabled !== usage.reportsEnabled ||
    limit !== usage.dailyLimit ||
    interval !== usage.minimumIntervalMinutes;
  const save = async () => {
    if (!valid || !dirty || saving) return;
    setSaving(true);
    try {
      const next = await service.updateAutomaticSettings({
        ...(enabled !== usage.reportsEnabled ? { reportsEnabled: enabled } : {}),
        ...(limit !== usage.dailyLimit ? { dailyLimit: limit } : {}),
        ...(interval !== usage.minimumIntervalMinutes ? { minimumIntervalMinutes: interval } : {}),
      });
      setUsage(next);
      setEnabledEdit(undefined);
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
    <div className="grid gap-3">
      <label className="flex items-center justify-between gap-3">
        {intl.formatMessage({ id: "zbot.auto.enable" })}
        <Switch
          data-testid="zbot-reports-enabled"
          checked={enabled}
          disabled={saving}
          onCheckedChange={setEnabledEdit}
        />
      </label>
      <label className="grid gap-1">
        {intl.formatMessage({ id: "zbot.auto.limit" })}
        <Input
          data-testid="zbot-automatic-limit"
          type="number"
          min={1}
          step={1}
          value={limitText}
          disabled={saving}
          onChange={(event) => setLimitEdit(event.target.value)}
          aria-invalid={!limitValid}
        />
      </label>
      <label className="grid gap-1">
        {intl.formatMessage({ id: "zbot.auto.interval" })}
        <Input
          data-testid="zbot-minimum-interval"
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
      <p>
        {intl.formatMessage(
          { id: "zbot.auto.used" },
          { used: usage.used, limit: usage.dailyLimit },
        )}
      </p>
      {usage.skipped.length ? (
        <div>
          <p>{intl.formatMessage({ id: "zbot.auto.skipped" })}</p>
          <ul>
            {usage.skipped.map((item, index) => (
              <li key={`${item.at}/${index}`}>
                {item.label} · {intl.formatMessage({ id: `zbot.schedule.${item.reason}` })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Button
        data-testid="zbot-automatic-save"
        disabled={saving || !dirty || !valid}
        onClick={() => void save()}
      >
        {intl.formatMessage({ id: "zbot.profile.save" })}
      </Button>
    </div>
  );
}

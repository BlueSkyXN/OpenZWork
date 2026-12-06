import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useExtensionGrantsService } from "@/extension-slots/adapters/useExtensionGrants.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZbotCard,
  ZbotRow,
  ZbotRowText,
  ZbotStatus,
  ZbotSubsection,
  zbotErrorMessage,
  type ZbotStatusMessage,
} from "./ZbotSettingsParts-openzwork.js";

export function ZbotRunSettings() {
  const service = useExtensionGrantsService();
  const { intl } = useZCodeIntl();
  const id = useId();
  const [limits, setLimits] = useState<{ daily: number; minutes: number } | null>(null);
  const [plans, setPlans] = useState<
    Awaited<ReturnType<NonNullable<typeof service>["readZbotOverview"]>>["plans"]
  >([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<ZbotStatusMessage | null>(null);
  useEffect(() => {
    let current = true;
    if (service)
      void service
        .readZbotOverview()
        .then(({ usage, plans }) => {
          if (current) {
            setLimits({ daily: usage.daily, minutes: usage.minutes });
            setPlans(plans);
          }
        })
        .catch((error: Error) => {
          if (current) setMessage(zbotErrorMessage(error));
        });
    return () => {
      current = false;
    };
  }, [service]);
  const visiblePlans = plans.filter(
    (p) => !p.managedByRoster && (p.status === "active" || p.status === "paused"),
  );
  const status = <ZbotStatus message={message} />;
  return (
    <ZbotSubsection
      headingId={id}
      title={intl.formatMessage({ id: "zbot.settings.run.title" })}
      description={intl.formatMessage({ id: "zbot.settings.run.description" })}
    >
      {limits ? (
        <ZbotCard>
          <form
            aria-labelledby={id}
            onSubmit={async (event) => {
              event.preventDefault();
              if (!service || saving) return;
              setSaving(true);
              try {
                await service.setZbotRunLimits(limits);
                setMessage({
                  text: intl.formatMessage({ id: "zbot.settings.saved" }),
                  error: false,
                });
              } catch (error) {
                setMessage(zbotErrorMessage(error));
              } finally {
                setSaving(false);
              }
            }}
          >
            <ZbotRow>
              <ZbotRowText
                title={
                  <label htmlFor={id + "-daily"} className="font-medium">
                    {intl.formatMessage({ id: "zbot.settings.run.daily" })}
                  </label>
                }
                meta={intl.formatMessage({ id: "zbot.settings.run.dailyHint" })}
              />
              <Input
                id={id + "-daily"}
                className="w-24 tabular-nums"
                size="lg"
                name="daily"
                type="number"
                required
                min={1}
                value={Number.isNaN(limits.daily) ? "" : limits.daily}
                onChange={(event) =>
                  setLimits({ ...limits, daily: event.currentTarget.valueAsNumber })
                }
              />
            </ZbotRow>
            <ZbotRow>
              <ZbotRowText
                title={
                  <label htmlFor={id + "-minutes"} className="font-medium">
                    {intl.formatMessage({ id: "zbot.settings.run.minutes" })}
                  </label>
                }
                meta={intl.formatMessage({ id: "zbot.settings.run.minutesHint" })}
              />
              <Input
                id={id + "-minutes"}
                className="w-24 tabular-nums"
                size="lg"
                name="minutes"
                type="number"
                required
                min={1}
                max={200}
                value={Number.isNaN(limits.minutes) ? "" : limits.minutes}
                onChange={(event) =>
                  setLimits({ ...limits, minutes: event.currentTarget.valueAsNumber })
                }
              />
            </ZbotRow>
            <ZbotRow className="justify-end">
              {status}
              <Button type="submit" variant="outline" disabled={saving}>
                {intl.formatMessage({ id: "zbot.settings.run.save" })}
              </Button>
            </ZbotRow>
          </form>
        </ZbotCard>
      ) : (
        status
      )}
      {visiblePlans.length > 0 ? (
        <div className="grid min-w-0 gap-2">
          <h4 className="text-ui-sm font-medium text-foreground-subtle">
            {intl.formatMessage({ id: "zbot.settings.run.plans" })}
          </h4>
          <ZbotCard>
            {visiblePlans.map((plan) => (
              <ZbotRow key={plan.id} data-zbot-plan={plan.id}>
                <ZbotRowText title={plan.title} />
                <Switch
                  aria-label={intl.formatMessage(
                    { id: "zbot.settings.planToggle" },
                    { title: plan.title },
                  )}
                  checked={plan.enabled}
                  disabled={saving}
                  onCheckedChange={async (enabled) => {
                    if (!service) return;
                    setSaving(true);
                    try {
                      await service.setZbotPlanEnabled({ id: plan.id, enabled });
                      setPlans((await service.readZbotOverview()).plans);
                    } catch (error) {
                      setMessage(zbotErrorMessage(error));
                    } finally {
                      setSaving(false);
                    }
                  }}
                />
              </ZbotRow>
            ))}
          </ZbotCard>
        </div>
      ) : null}
    </ZbotSubsection>
  );
}

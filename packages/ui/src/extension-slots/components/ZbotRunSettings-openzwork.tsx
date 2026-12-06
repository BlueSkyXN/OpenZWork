import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useExtensionGrantsService } from "@/extension-slots/adapters/useExtensionGrants.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function ZbotRunSettings() {
  const service = useExtensionGrantsService();
  const { locale } = useZCodeIntl();
  const zh = locale.startsWith("zh");
  const [limits, setLimits] = useState<{ daily: number; minutes: number } | null>(null);
  const [plans, setPlans] = useState<
    Awaited<ReturnType<NonNullable<typeof service>["readZbotOverview"]>>["plans"]
  >([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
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
          if (current) setMessage(error.message);
        });
    return () => {
      current = false;
    };
  }, [service]);
  return (
    <form
      className="mt-3 grid gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!service || !limits || saving) return;
        setSaving(true);
        try {
          await service.setZbotRunLimits(limits);
          setMessage(zh ? "已保存" : "Saved");
        } catch (error) {
          setMessage(error instanceof Error ? error.message : String(error));
        } finally {
          setSaving(false);
        }
      }}
    >
      {limits && (
        <>
          <label className="grid gap-1 text-ui-base">
            {zh ? "每日自动轮次上限" : "Daily automatic turn limit"}
            <input
              className="rounded border border-border bg-background px-2 py-1"
              name="daily"
              type="number"
              required
              min={1}
              value={Number.isNaN(limits.daily) ? "" : limits.daily}
              onChange={(event) =>
                setLimits({ ...limits, daily: event.currentTarget.valueAsNumber })
              }
            />
          </label>
          <label className="grid gap-1 text-ui-base">
            {zh ? "最短定时间隔（分钟）" : "Minimum schedule interval (minutes)"}
            <input
              className="rounded border border-border bg-background px-2 py-1"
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
          </label>
          <Button type="submit" variant="outline" size="sm" disabled={saving}>
            {zh ? "保存运行设置" : "Save running preferences"}
          </Button>
        </>
      )}
      {plans
        .filter((p) => !p.managedByRoster && (p.status === "active" || p.status === "paused"))
        .map((plan) => (
          <label key={plan.id} className="flex items-center gap-2 text-ui-base">
            <input
              type="checkbox"
              checked={plan.enabled}
              disabled={saving}
              onChange={async (event) => {
                if (!service) return;
                setSaving(true);
                try {
                  await service.setZbotPlanEnabled({
                    id: plan.id,
                    enabled: event.currentTarget.checked,
                  });
                  setPlans((await service.readZbotOverview()).plans);
                } catch (e) {
                  setMessage(e instanceof Error ? e.message : String(e));
                } finally {
                  setSaving(false);
                }
              }}
            />
            {plan.title}
          </label>
        ))}
      {message && (
        <p role="status" className="text-ui-sm">
          {message}
        </p>
      )}
    </form>
  );
}

import { ZbotPreferences } from "./ZbotPreferences.js";
import { useState } from "react";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import type { ZbotEntryProps } from "@/zbot-openzwork/contract.js";
import { useZbot } from "@/zbot-openzwork/useZbot.js";

/** 设置 → Zbot。启用开关和助理配置都由当前 Host 保存。 */
export function ZbotSettingsSection(props: ZbotEntryProps) {
  const { intl } = useZCodeIntl();
  const { service, overview, setEnabled, modelSelectionService, grantService } = useZbot(props);
  const [saving, setSaving] = useState(false);
  const label = intl.formatMessage({ id: "zbot.settings.enabled" });

  const save = async (enabled: boolean) => {
    if (!service) return;
    setSaving(true);
    try {
      await setEnabled(enabled);
    } catch (error) {
      logger.warn("[zbot] 保存启用状态失败", { error: String(error) });
      toast(intl.formatMessage({ id: "zbot.settings.saveError" }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <SettingsGroupCard>
        <SettingsRow
          searchId="zbot.settings.enabled"
          controlLayout="wide"
          label={label}
          description={intl.formatMessage({ id: "zbot.settings.enabledDescription" })}
          control={
            <Switch
              data-testid="zbot-settings-enabled"
              aria-label={label}
              checked={overview?.enabled === true}
              disabled={!service || overview === null || saving}
              onCheckedChange={(enabled) => void save(enabled)}
            />
          }
        />
      </SettingsGroupCard>
      {service && overview?.enabled && (
        <ZbotPreferences
          service={service}
          modelSelectionService={modelSelectionService}
          grantService={grantService}
        />
      )}
    </div>
  );
}

import { useState } from "react";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import type { ZbotEntryProps } from "@/zbot-openzwork/contract.js";
import { useZbot } from "@/zbot-openzwork/useZbot.js";

/** 设置 → Zbot：启用开关。状态由 Host 的 Zbot 服务写入随包插件的用户级启用状态。 */
export function ZbotSettingsSection(props: ZbotEntryProps) {
  const { intl } = useZCodeIntl();
  const { service, overview, refresh } = useZbot(props);
  const [saving, setSaving] = useState(false);
  const label = intl.formatMessage({ id: "zbot.settings.enabled" });

  const save = async (enabled: boolean) => {
    if (!service) return;
    setSaving(true);
    try {
      await service.setEnabled(enabled);
      await refresh();
    } catch (error) {
      logger.warn("[zbot] 保存启用状态失败", { error: String(error) });
      toast(intl.formatMessage({ id: "zbot.settings.saveError" }));
    } finally {
      setSaving(false);
    }
  };

  return (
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
  );
}

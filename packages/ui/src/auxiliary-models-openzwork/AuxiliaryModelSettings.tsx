import { useState } from "react";
import type { ModelSelection } from "@zcode/shared";
import type { IServiceAccessor } from "@/auxiliary-models-openzwork/contract.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { updateSettingsAndRefreshSnapshot, useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { ModelChoiceField } from "@/auxiliary-models-openzwork/ModelChoiceField.js";

type Key = "memoryModelSelection" | "compactionModelSelection";

/**
 * OpenZWork(OZ-F016)：本设备后台记忆与上下文压缩的模型。未设置时用会话模型；
 * 修改后在会话下次启动或恢复时生效。
 */
export function AuxiliaryModelSettings({ services }: { services: IServiceAccessor }) {
  const { intl } = useZCodeIntl();
  const { settings, refresh } = useSettings({ services });
  const catalog = useModelSelectionServiceView(services.modelSelectionService, true);
  const view = catalog.state.status === "ready" ? catalog.state.view : null;
  const [saving, setSaving] = useState<Key | null>(null);
  if (!settings) return null;

  const save = async (key: Key, next: ModelSelection | null) => {
    setSaving(key);
    try {
      await updateSettingsAndRefreshSnapshot({
        settingService: services.settingService,
        patch: { [key]: next },
      });
      await refresh();
    } catch (error) {
      logger.warn("[auxiliary-models] save failed", error);
      toast(intl.formatMessage({ id: "auxiliaryModels.saveFailed" }), { variant: "warning" });
    } finally {
      setSaving(null);
    }
  };
  const inheritOptions = [
    { key: "session", label: intl.formatMessage({ id: "auxiliaryModels.inheritSession" }) },
  ];
  const row = (key: Key, titleId: string, descriptionId: string) => (
    <SettingsRow
      label={intl.formatMessage({ id: titleId })}
      description={intl.formatMessage({ id: descriptionId })}
      control={
        <ModelChoiceField
          value={
            settings[key]
              ? { kind: "custom", selection: settings[key] }
              : { kind: "inherit", key: "session" }
          }
          inheritOptions={inheritOptions}
          modelSelectionView={view}
          disabled={saving !== null}
          testId={`auxiliary-model-${key}`}
          onChange={(next) => void save(key, next.kind === "custom" ? next.selection : null)}
        />
      }
    />
  );
  return (
    <SettingsGroupCard>
      {row("memoryModelSelection", "auxiliaryModels.memory", "auxiliaryModels.memoryDescription")}
      {row(
        "compactionModelSelection",
        "auxiliaryModels.compaction",
        "auxiliaryModels.compactionDescription",
      )}
    </SettingsGroupCard>
  );
}

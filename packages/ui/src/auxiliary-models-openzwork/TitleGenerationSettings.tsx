import { useState } from "react";
import type { ModelSelection, TitleGenerationStrategy } from "@zcode/shared";
import type { IServiceAccessor } from "@/auxiliary-models-openzwork/contract.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { updateSettingsAndRefreshSnapshot, useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { ModelChoiceField } from "@/auxiliary-models-openzwork/ModelChoiceField.js";

type Key = "titleGenerationStrategy" | "titleModelSelection";

const STRATEGIES: TitleGenerationStrategy[] = ["auto", "first_input", "off"];

/**
 * OpenZWork(OZ-F020)：本设备会话标题的策略与生成模型。未设置时自动生成并继承会话模型；
 * 修改后在会话下次启动或恢复时生效。
 */
export function TitleGenerationSettings({ services }: { services: IServiceAccessor }) {
  const { intl } = useZCodeIntl();
  const { settings, refresh } = useSettings({ services });
  const catalog = useModelSelectionServiceView(services.modelSelectionService, true);
  const view = catalog.state.status === "ready" ? catalog.state.view : null;
  const [saving, setSaving] = useState<Key | null>(null);
  if (!settings) return null;

  const save = async (
    ...[key, next]: [Key, TitleGenerationStrategy] | [Key, ModelSelection | null]
  ) => {
    setSaving(key);
    try {
      await updateSettingsAndRefreshSnapshot({
        settingService: services.settingService,
        patch: { [key]: next },
      });
      await refresh();
    } catch (error) {
      logger.warn("[session-title] save failed", error);
      toast(intl.formatMessage({ id: "auxiliaryModels.saveFailed" }), { variant: "warning" });
    } finally {
      setSaving(null);
    }
  };
  const inheritOptions = [
    { key: "session", label: intl.formatMessage({ id: "auxiliaryModels.inheritSession" }) },
  ];
  const strategy = settings.titleGenerationStrategy ?? "auto";

  return (
    <SettingsGroupCard>
      <SettingsRow
        searchId="sessionTitle.strategy"
        label={intl.formatMessage({ id: "sessionTitle.strategy" })}
        description={intl.formatMessage({ id: "sessionTitle.strategyDescription" })}
        control={
          <Select
            value={strategy}
            disabled={saving !== null}
            onValueChange={(next) =>
              void save("titleGenerationStrategy", next as TitleGenerationStrategy)
            }
          >
            <SelectTrigger
              className="h-8 w-fit min-w-36 max-w-52 rounded-lg px-3 text-ui-base"
              data-testid="settings-session-title-strategy"
              aria-label={intl.formatMessage({ id: "sessionTitle.strategy" })}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STRATEGIES.map((value) => (
                <SelectItem key={value} value={value}>
                  {intl.formatMessage({
                    id:
                      value === "first_input"
                        ? "sessionTitle.strategy.firstInput"
                        : `sessionTitle.strategy.${value}`,
                  })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        searchId="sessionTitle.model"
        label={intl.formatMessage({ id: "sessionTitle.model" })}
        description={intl.formatMessage({ id: "sessionTitle.modelDescription" })}
        control={
          <ModelChoiceField
            value={
              settings.titleModelSelection
                ? { kind: "custom", selection: settings.titleModelSelection }
                : { kind: "inherit", key: "session" }
            }
            inheritOptions={inheritOptions}
            modelSelectionView={view}
            disabled={saving !== null}
            testId="auxiliary-model-titleModelSelection"
            onChange={(next) =>
              void save("titleModelSelection", next.kind === "custom" ? next.selection : null)
            }
          />
        }
      />
    </SettingsGroupCard>
  );
}

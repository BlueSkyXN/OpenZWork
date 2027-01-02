import { useEffect, useState } from "react";
import type {
  IModelSelectionService,
  IZbotService,
  ZbotAuxiliaryModelSetting,
  ZbotModelSettings,
} from "@/zbot-openzwork/contract.js";
import { ModelChoiceField, type ModelChoice } from "@/auxiliary-models-openzwork/index.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

type Key = keyof ZbotModelSettings;

const toChoice = (setting: ZbotModelSettings[Key]): ModelChoice =>
  setting.mode === "custom"
    ? { kind: "custom", selection: setting.selection }
    : { kind: "inherit", key: setting.mode };

/** 核心助理的对话、后台记忆与上下文压缩模型；每次修改整份保存。 */
export function ZbotModelForm(props: {
  service: IZbotService;
  assistantId?: string;
  modelSelectionService: IModelSelectionService | undefined;
}) {
  const { intl } = useZCodeIntl();
  const assistantId = props.assistantId ?? "core";
  const catalog = useModelSelectionServiceView(props.modelSelectionService, true);
  const view = catalog.state.status === "ready" ? catalog.state.view : null;
  const [settings, setSettings] = useState<ZbotModelSettings | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    props.service
      .getModelSettings(assistantId)
      .then((loaded) => {
        if (active) setSettings(loaded);
      })
      .catch((error) => logger.warn("[zbot] model settings unavailable", error));
    return () => {
      active = false;
    };
  }, [props.service, assistantId]);

  if (!settings) return null;
  const save = async (next: ZbotModelSettings) => {
    setSaving(true);
    try {
      setSettings(await props.service.saveModelSettings({ assistantId, settings: next }));
    } catch (error) {
      logger.warn("[zbot] model settings save failed", error);
      toast(intl.formatMessage({ id: "zbot.models.saveFailed" }), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };
  const label = (id: string) => intl.formatMessage({ id });
  const auxiliaryOptions = [
    { key: "inherit-global", label: label("zbot.models.inheritGlobal") },
    { key: "chat", label: label("zbot.models.useChat") },
  ];
  const auxiliary = (choice: ModelChoice): ZbotAuxiliaryModelSetting =>
    choice.kind === "custom"
      ? { mode: "custom", selection: choice.selection }
      : { mode: choice.key === "chat" ? "chat" : "inherit-global" };
  const rows: Array<{ key: Key; title: string; description: string }> = [
    { key: "chat", title: "zbot.models.chat", description: "zbot.models.chatDescription" },
    { key: "memory", title: "zbot.models.memory", description: "zbot.models.memoryDescription" },
    {
      key: "compaction",
      title: "zbot.models.compaction",
      description: "zbot.models.compactionDescription",
    },
  ];
  return (
    <div className="flex flex-col divide-y divide-border" data-testid="zbot-model-form">
      {rows.map((row) => (
        <section
          key={row.key}
          aria-label={label(row.title)}
          className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
        >
          <div className="min-w-0 flex-1 basis-56">
            <div className="text-ui-base font-medium text-foreground">{label(row.title)}</div>
            {/* 修复原因：styles.css 未定义 --color-muted-foreground，改用语义令牌 text-foreground-subtle。 */}
            <div className="mt-0.5 text-ui-sm text-foreground-subtle">{label(row.description)}</div>
          </div>
          <ModelChoiceField
            value={toChoice(settings[row.key])}
            inheritOptions={
              row.key === "chat"
                ? [
                    ...(assistantId !== "core"
                      ? [{ key: "inherit-core", label: label("zbot.models.inheritCore") }]
                      : []),
                    { key: "inherit-default", label: label("zbot.models.inheritDefault") },
                  ]
                : auxiliaryOptions
            }
            modelSelectionView={view}
            disabled={saving}
            testId={`zbot-model-${row.key}`}
            onChange={(choice) =>
              void save(
                row.key === "chat"
                  ? {
                      ...settings,
                      chat:
                        choice.kind === "custom"
                          ? { mode: "custom", selection: choice.selection }
                          : {
                              mode:
                                choice.key === "inherit-core" ? "inherit-core" : "inherit-default",
                            },
                    }
                  : { ...settings, [row.key]: auxiliary(choice) },
              )
            }
          />
        </section>
      ))}
    </div>
  );
}

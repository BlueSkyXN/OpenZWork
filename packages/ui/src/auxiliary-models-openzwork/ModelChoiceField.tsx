import { useMemo } from "react";
import { completeNewModelSelection } from "@zcode/provider";
import { ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  buildRegistryModelSelectGroups,
  resolveModelDisplayName,
} from "@/lib/modelSelectionGroups.js";
import { resolveModelThoughtOption } from "@/lib/modelThoughtOption.js";
import { encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/zcodeSessionProjection.js";
import { ModelConfigSelect, type ModelSelectFooterAction } from "@/ModelConfigSelect.js";
import type { ModelChoiceFieldProps } from "@/auxiliary-models-openzwork/contract.js";

const INHERIT = "inherit";
const NEVER_LOCKED = () => false;

/** OpenZWork(OZ-F016)：继承或自定义模型；自定义时可选该模型支持的思考强度。 */
export function ModelChoiceField(props: ModelChoiceFieldProps) {
  const { intl } = useZCodeIntl();
  const view = props.modelSelectionView;
  const groups = useMemo(
    () =>
      view
        ? buildRegistryModelSelectGroups(ZCODE_AGENT_PROVIDER, view, {
            startPlanBadgeLabel: intl.formatMessage({
              id: "settings.modelProvider.connectionMode.startPlanBadge",
            }),
            apiKeyLabel: intl.formatMessage({ id: "settings.modelProvider.apiKey" }),
            codingPlanLabel: intl.formatMessage({
              id: "settings.modelProvider.connectionMode.codingPlan",
            }),
          })
        : [],
    [intl, view],
  );
  const value = props.value
    ? encodeCustomModelValue(props.value.providerId, props.value.modelId)
    : INHERIT;
  const label =
    value === INHERIT
      ? props.inheritLabel
      : (resolveModelDisplayName(groups, value) ?? props.value!.modelId);
  const thought =
    props.value && view
      ? resolveModelThoughtOption({
          modelSelectionView: view,
          providerId: props.value.providerId,
          modelId: props.value.modelId,
          currentValue: props.value.options?.reasoningLevel,
        })
      : null;
  const footerActions: ModelSelectFooterAction[] = [
    {
      key: "model-choice:inherit",
      label: props.inheritLabel,
      onSelect: () => props.onChange(null),
      selected: value === INHERIT,
    },
  ];
  const choose = (next: string) => {
    if (next === INHERIT) return props.onChange(null);
    const base = parseModelPickerValue(next);
    // 新选的模型带上它的默认思考强度，界面显示的档位与保存的一致。
    const completed = view
      ? completeNewModelSelection(view, { providerId: base.providerId, modelId: base.modelId })
      : undefined;
    props.onChange(completed ?? { providerId: base.providerId, modelId: base.modelId });
  };
  return (
    <div
      className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2"
      data-testid={props.testId}
    >
      <ModelConfigSelect
        modelGroups={groups}
        normalizedValue={value}
        triggerLabel={label}
        showManageModelsAction={false}
        lockReasonMessage=""
        isItemLocked={NEVER_LOCKED}
        onValueChange={choose}
        footerActions={footerActions}
        manageModelsLabel={intl.formatMessage({ id: "chat.toolbar.model.manageModels" })}
        contentSide="bottom"
        contentAlign="end"
        focusSelectorOnClose={null}
        labelVisibilityClassName="inline-flex min-w-0"
        triggerClassName="h-8 w-fit max-w-52 min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused focus-visible:bg-input-focused"
        triggerLabelClassName="inline-flex min-w-0 truncate text-left"
        disabled={props.disabled}
      />
      {thought && props.value ? (
        <Select
          value={
            typeof thought.currentValue === "string" && thought.currentValue
              ? thought.currentValue
              : undefined
          }
          disabled={props.disabled}
          onValueChange={(reasoningLevel) =>
            props.onChange({
              ...props.value!,
              options: { ...props.value!.options, reasoningLevel },
            })
          }
        >
          <SelectTrigger
            className="h-8 w-fit min-w-24 rounded-lg px-3 text-ui-base"
            aria-label={intl.formatMessage({ id: "auxiliaryModels.reasoning" })}
          >
            <SelectValue placeholder={intl.formatMessage({ id: "auxiliaryModels.reasoning" })} />
          </SelectTrigger>
          <SelectContent position="popper" align="end" sideOffset={4}>
            {(thought.options ?? []).map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}

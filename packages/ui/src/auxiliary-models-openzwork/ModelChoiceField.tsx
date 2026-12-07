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
import { thoughtLevelLabelId } from "@/chat-input-toolbar/thoughtLevelLabels.js";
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

/** OpenZWork(OZ-F016)：继承某个来源或自定义模型；自定义时可选该模型支持的思考强度。 */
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
  const custom = props.value.kind === "custom" ? props.value.selection : null;
  const inheritKey = props.value.kind === "inherit" ? props.value.key : null;
  const value = custom ? encodeCustomModelValue(custom.providerId, custom.modelId) : INHERIT;
  const label = custom
    ? (resolveModelDisplayName(groups, value) ?? custom.modelId)
    : (props.inheritOptions.find((option) => option.key === inheritKey) ?? props.inheritOptions[0])
        ?.label;
  const thought =
    custom && view
      ? resolveModelThoughtOption({
          modelSelectionView: view,
          providerId: custom.providerId,
          modelId: custom.modelId,
          currentValue: custom.options?.reasoningLevel,
          // 与输入框的思考强度菜单用同一张词条表；表里没有的档位显示服务商原名。
          formatLevelName: (level) => {
            const id = thoughtLevelLabelId(level);
            return id ? intl.formatMessage({ id }) : level;
          },
        })
      : null;
  const footerActions: ModelSelectFooterAction[] = props.inheritOptions.map((option) => ({
    key: `model-choice:inherit:${option.key}`,
    label: option.label,
    onSelect: () => props.onChange({ kind: "inherit", key: option.key }),
    selected: inheritKey === option.key,
  }));
  const choose = (next: string) => {
    if (next === INHERIT) return;
    const base = parseModelPickerValue(next);
    // 新选的模型带上它的默认思考强度，界面显示的档位与保存的一致。
    const completed = view
      ? completeNewModelSelection(view, { providerId: base.providerId, modelId: base.modelId })
      : undefined;
    props.onChange({
      kind: "custom",
      selection: completed ?? { providerId: base.providerId, modelId: base.modelId },
    });
  };
  return (
    <div
      className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2"
      data-testid={props.testId}
    >
      <ModelConfigSelect
        modelGroups={groups}
        normalizedValue={value}
        triggerLabel={label ?? ""}
        showManageModelsAction={false}
        lockReasonMessage=""
        isItemLocked={NEVER_LOCKED}
        onValueChange={choose}
        footerActions={footerActions}
        // 与输入框的模型选择器区分，页面上可能同时存在两者。
        {...(props.testId ? { triggerTestId: `${props.testId}-model` } : {})}
        manageModelsLabel={intl.formatMessage({ id: "chat.toolbar.model.manageModels" })}
        contentSide="bottom"
        contentAlign="end"
        focusSelectorOnClose={null}
        labelVisibilityClassName="inline-flex min-w-0"
        triggerClassName="h-8 w-fit max-w-52 min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused focus-visible:bg-input-focused"
        triggerLabelClassName="inline-flex min-w-0 truncate text-left"
        disabled={props.disabled}
      />
      {thought && custom ? (
        <Select
          value={
            typeof thought.currentValue === "string" && thought.currentValue
              ? thought.currentValue
              : undefined
          }
          disabled={props.disabled}
          onValueChange={(reasoningLevel) =>
            props.onChange({
              kind: "custom",
              selection: { ...custom, options: { ...custom.options, reasoningLevel } },
            })
          }
        >
          <SelectTrigger
            className="h-8 w-fit min-w-24 rounded-lg px-3 text-ui-base"
            data-testid={props.testId ? `${props.testId}-reasoning` : undefined}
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

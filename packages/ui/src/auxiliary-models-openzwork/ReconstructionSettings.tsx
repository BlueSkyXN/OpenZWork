import { DEFAULT_RECONSTRUCTION_OPTIONS, type ReconstructionOptions } from "@zcode/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type Options = Required<ReconstructionOptions>;
interface Props {
  value?: ReconstructionOptions;
  disabled: boolean;
  onChange: (value: ReconstructionOptions) => void;
}

export function ReconstructionSettings({ value, disabled, onChange }: Props) {
  const { intl, locale } = useZCodeIntl();
  const options = { ...DEFAULT_RECONSTRUCTION_OPTIONS, ...value };
  const label = (key: string) => intl.formatMessage({ id: "reconstruction." + key });
  const update = <K extends keyof Options>(key: K, next: Options[K]) =>
    onChange({ ...value, [key]: next });
  const noBudget = options.extraRequests === 0;
  const toggle = (key: "background" | "parallel") => (
    <SettingsRow
      label={label(key)}
      control={
        <Switch
          data-testid={"settings-reconstruction-" + key}
          aria-label={label(key)}
          disabled={disabled || noBudget}
          checked={!noBudget && options[key]}
          onCheckedChange={(checked) => update(key, checked)}
        />
      }
    />
  );
  function choice<K extends keyof Options>(
    key: K,
    values: readonly Options[K][],
    blocked = false,
    description?: string,
  ) {
    const format = (v: Options[K]) => {
      if (typeof v !== "number") return label(key === "recall" && v === "auto" ? "gap" : String(v));
      if (key === "extraRequests") return v === 0 ? label("off") : String(v);
      if (v === 0) return label("auto");
      if (key === "startPercent") return v + "%";
      return key === "maxTokens" ? v.toLocaleString(locale) + " tokens" : String(v);
    };
    const choices = values.includes(options[key]) ? values : [...values, options[key]];
    return (
      <SettingsRow
        controlLayout="wide"
        label={label(key)}
        description={description}
        control={
          <Select
            value={String(options[key])}
            disabled={disabled || blocked}
            onValueChange={(raw) => {
              const selected = choices.find((v) => String(v) === raw);
              if (selected !== undefined) update(key, selected);
            }}
          >
            {/* 修复原因：此前未指定固定列宽导致相邻下拉框宽窄参差，统一为 size="lg" 与固定右列宽度。 */}
            <SelectTrigger
              data-testid={"settings-reconstruction-" + key}
              aria-label={label(key)}
              size="lg"
              className="w-full min-w-0 tabular-nums sm:w-44"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((v) => (
                <SelectItem key={String(v)} value={String(v)}>
                  {format(v)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    );
  }
  return (
    <>
      {choice("retention", ["adaptive", "compact", "balanced", "high"])}
      {choice("recall", ["off", "explicit", "auto"], false, label("recallHint"))}
      {choice("tools", ["minimal", "smart", "detailed", "full"])}
      {choice(
        "maxTokens",
        [0, 32000, 64000, 128000, 192000, 256000, 320000, 512000],
        false,
        label("budgetHint"),
      )}
      {choice("extraRequests", [0, 1, 2, 3, 4, 5, 6, 7, 8], false, label("cost"))}
      {toggle("background")}
      {options.background &&
        !noBudget &&
        choice("startPercent", [0, 40, 50, 60, 65, 70, 75, 80, 85, 90])}
      {toggle("parallel")}
      {options.parallel && !noBudget && choice("concurrency", [1, 2, 3, 4, 6, 8])}
      {choice("review", ["off", "auto", "always"], noBudget, label("reviewHint"))}
    </>
  );
}

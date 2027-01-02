import { useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useProviderModelDiscovery } from "@/hooks/useProviderModelDiscovery.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog.js";
import type { ProviderModelDiscoveryDialogProps } from "./contract.js";

/** 外层按 Provider/open 挂载；一次弹窗就是一份选择草稿。 */
export function ProviderModelDiscoveryDialog(props: ProviderModelDiscoveryDialogProps) {
  if (!props.open) return null;
  return <DiscoveryContents key={props.providerId} {...props} />;
}
function DiscoveryContents({
  providerId,
  providerName,
  models,
  open,
  onOpenChange,
  onAddModel,
  onConfigure,
}: ProviderModelDiscoveryDialogProps) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.modelProvider.discovery.${key}` });
  const query = useProviderModelDiscovery(providerId, open);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [saved, setSaved] = useState<Set<string>>(() => new Set());
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const existing = new Set([...models.map((model) => model.modelId), ...saved]);
  const candidates = query.result?.ok ? query.result.models : [];
  const selectedIds = [...selected].filter((id) => !existing.has(id));
  const commit = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setFailed(new Set());
    const failures = new Set<string>();
    try {
      for (const modelId of selectedIds) {
        try {
          const resolution = await query.resolve(modelId);
          await onAddModel({
            kind: "candidate",
            modelId,
            builtin: false,
            personalConfig: {},
            config: resolution.effectiveConfig,
            inheritedConfig: resolution.inheritedConfig,
            useRecommendedConfig: true,
            hasPersonalConfig: false,
            executable: false,
            selectable: false,
          });
          setSaved((previous) => new Set([...previous, modelId]));
          setSelected((previous) => {
            const next = new Set(previous);
            next.delete(modelId);
            return next;
          });
        } catch {
          failures.add(modelId);
        }
      }
      setFailed(failures);
      if (!failures.size) onOpenChange(false);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!savingRef.current) onOpenChange(value);
      }}
    >
      {/* 高度随视口立即更新，避免缩窗时沿用旧高度，把关闭和添加按钮挤出视口。 */}
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] max-w-lg flex-col overflow-y-auto transition-none"
        data-testid="provider-model-discovery-dialog"
      >
        <DialogHeader className="shrink-0 pr-7 [overflow-wrap:anywhere]">
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{providerName || providerId}</DialogDescription>
        </DialogHeader>
        {query.loading ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg bg-surface px-3 py-4 text-ui-sm text-foreground-subtle"
          >
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            <span>{t("loading")}</span>
          </div>
        ) : null}
        {query.result && !query.result.ok ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive-surface px-3 py-2.5 text-ui-sm text-destructive-surface-foreground"
          >
            <p className="min-w-0 flex-1">{t(`error.${query.result.error}`)}</p>
            <Button variant="outline" size="sm" onClick={query.refresh}>
              {t("retry")}
            </Button>
          </div>
        ) : null}
        {query.result?.ok && !candidates.length ? (
          <p
            role="status"
            className="rounded-lg bg-surface px-3 py-4 text-ui-sm text-foreground-subtle"
          >
            {t("empty")}
          </p>
        ) : null}
        {candidates.length ? (
          <div className="max-h-80 min-h-16 overflow-y-auto rounded-xl border border-border">
            {candidates.map((candidate) => {
              const added = existing.has(candidate.modelId);
              const incomplete = candidate.configComplete !== true;
              const rowDisabled = added || incomplete || saving;
              return (
                <div
                  key={candidate.modelId}
                  className="flex min-w-0 items-center justify-between gap-2 border-b border-border p-3 transition-colors last:border-b-0 hover:bg-hover"
                >
                  <label
                    className={`flex min-w-0 flex-1 items-start gap-2.5 text-ui-base ${rowDisabled ? "cursor-default" : "cursor-pointer"}`}
                  >
                    <Checkbox
                      className="mt-0.5"
                      disabled={rowDisabled}
                      checked={!added && selected.has(candidate.modelId)}
                      onCheckedChange={(checked) =>
                        setSelected((previous) => {
                          const next = new Set(previous);
                          if (checked === true) next.add(candidate.modelId);
                          else next.delete(candidate.modelId);
                          return next;
                        })
                      }
                      aria-label={candidate.modelId}
                    />
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="block break-all font-mono text-ui-base text-foreground">
                        {candidate.modelId}
                      </span>
                      <span
                        className={
                          added
                            ? "inline-flex items-center rounded-md bg-tag px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle"
                            : incomplete
                              ? "inline-flex items-center rounded-md bg-warning-surface px-1.5 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"
                              : "inline-flex items-center rounded-md bg-success-surface px-1.5 py-0.5 text-ui-xs font-medium text-success-surface-foreground"
                        }
                      >
                        {added ? t("added") : incomplete ? t("incomplete") : t("ready")}
                      </span>
                      {failed.has(candidate.modelId) ? (
                        <span className="block text-ui-sm text-destructive">{t("saveFailed")}</span>
                      ) : null}
                    </span>
                  </label>
                  {!added && incomplete ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={saving}
                      onClick={() => {
                        onOpenChange(false);
                        onConfigure(candidate.modelId);
                      }}
                    >
                      {t("configure")}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {query.result?.ok && query.result.truncated ? (
          <p className="text-ui-sm text-foreground-subtle">{t("truncated")}</p>
        ) : null}
        <DialogFooter className="shrink-0">
          <Button variant="outline" size="lg" disabled={saving} onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            size="lg"
            disabled={saving || !selectedIds.length || query.loading}
            onClick={() => void commit()}
            data-testid="provider-model-discovery-add"
          >
            {saving
              ? t("saving")
              : intl.formatMessage(
                  { id: "settings.modelProvider.discovery.addSelected" },
                  { count: selectedIds.length },
                )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

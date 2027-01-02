import { useRef } from "react";
import { LoaderCircle } from "lucide-react";
import { CONFIG_PACKAGE_CATEGORIES, type ConfigCategory } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import type { ConfigPackageSectionProps } from "./contract.js";
import { rowId, useConfigPackage } from "./useConfigPackage.js";

function statusPillClassName(status: string): string {
  if (status === "blocked" || status === "failed") {
    return "bg-destructive-surface text-destructive-surface-foreground";
  }
  if (status === "different" || status === "conflict" || status === "skipped") {
    return "bg-warning-surface text-warning-surface-foreground";
  }
  if (status === "new" || status === "added" || status === "overwritten" || status === "applied") {
    return "bg-success-surface text-success-surface-foreground";
  }
  return "bg-tag text-foreground-subtle";
}

export function ConfigPackageSection({ service }: ConfigPackageSectionProps) {
  const ui = useConfigPackage(service);
  const { intl } = useZCodeIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id: "configPackage." + id }, values);
  const invoker = useRef<HTMLButtonElement | null>(null);
  if (!ui.available) return null;
  const { screen } = ui;
  const preview = screen.page === "preview" ? screen.preview : undefined;
  const candidate = preview?.defaultModelCandidate;
  const defaultModel =
    candidate &&
    preview.rows.some(
      (row) =>
        row.category === "providers" &&
        row.key === candidate.providerId &&
        (row.status === "same" || ui.selected.has(rowId(row))),
    )
      ? candidate
      : undefined;
  const categoryName = (id: ConfigCategory) => t("category." + id);
  const description =
    screen.page === "preview"
      ? t("previewHelp")
      : screen.page === "categories"
        ? t("chooseHelp")
        : undefined;
  return (
    <section className="space-y-2" data-testid="config-package-section">
      {/* 修复原因：原入口为裸 <section> 且内部弹窗使用原生 checkbox、无语义色警告与空白 loading 页，现对齐 SettingsGroupCard、Radix Checkbox 与 DESIGN.md 语义表面规范。 */}
      <SettingsGroupCard>
        <SettingsRow
          label={t("title")}
          description={t("chooseHelp")}
          controlLayout="wide"
          control={
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                size="lg"
                data-testid="config-package-export"
                disabled={screen.page !== "closed"}
                onClick={(e) => {
                  invoker.current = e.currentTarget;
                  ui.openExport();
                }}
              >
                {t("export")}
              </Button>
              <Button
                variant="outline"
                size="lg"
                data-testid="config-package-import"
                disabled={screen.page !== "closed"}
                onClick={(e) => {
                  invoker.current = e.currentTarget;
                  void ui.openImport();
                }}
              >
                {t("import")}
              </Button>
            </div>
          }
        />
      </SettingsGroupCard>
      <Dialog
        open={screen.page !== "closed"}
        onOpenChange={(open) => {
          if (!open) ui.close();
        }}
      >
        <DialogContent
          data-testid="config-package-dialog"
          className="flex max-h-[85dvh] min-w-0 flex-col sm:max-w-lg"
          showCloseButton={screen.page !== "loading"}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            invoker.current?.focus();
          }}
          {...(description ? {} : { "aria-describedby": undefined })}
        >
          <DialogHeader className="pr-7">
            <DialogTitle>{t("page." + screen.page)}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          <div className="min-h-0 min-w-0 space-y-3 overflow-y-auto break-words text-ui-base">
            {screen.page === "loading" && (
              <div
                role="status"
                className="flex items-center justify-center gap-2 rounded-xl bg-surface px-4 py-6 text-ui-sm text-foreground-subtle"
              >
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                <span>{t("page.loading")}</span>
              </div>
            )}
            {screen.page === "categories" && (
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {CONFIG_PACKAGE_CATEGORIES.map((id) => (
                  <label
                    key={id}
                    className="flex cursor-pointer items-center gap-2.5 px-3 py-2.5 transition-colors hover:bg-surface-hover"
                  >
                    <Checkbox
                      data-testid={"config-package-category-" + id}
                      checked={ui.categories.includes(id)}
                      onCheckedChange={() => ui.toggleCategory(id)}
                    />
                    <span className="text-ui-base text-foreground">{categoryName(id)}</span>
                  </label>
                ))}
              </div>
            )}
            {screen.page === "confirm" && (
              <div className="space-y-2 rounded-xl bg-warning-surface px-4 py-3 text-ui-sm leading-relaxed text-warning-surface-foreground">
                <p className="font-medium">{t("plaintext")}</p>
                {ui.categories.includes("providers") && <p>{t("sensitive.providers")}</p>}
                {ui.categories.includes("mcp") && <p>{t("sensitive.mcp")}</p>}
                {ui.categories.includes("hooks") && <p>{t("sensitive.hooks")}</p>}
              </div>
            )}
            {screen.page === "preview" && (
              <>
                {(screen.preview.differentVersion || screen.preview.differentPlatform) && (
                  <div className="space-y-1 rounded-xl bg-warning-surface px-3.5 py-2.5 text-ui-sm text-warning-surface-foreground">
                    {screen.preview.differentVersion && (
                      <p>{t("version", { version: screen.preview.appVersion })}</p>
                    )}
                    {screen.preview.differentPlatform && (
                      <p>{t("platform", { platform: screen.preview.sourcePlatform })}</p>
                    )}
                  </div>
                )}
                {defaultModel && (
                  <p
                    data-testid="config-package-default-preview"
                    className="rounded-xl border border-border bg-surface px-3.5 py-2.5 text-ui-sm text-foreground"
                  >
                    {t("defaultPreview", defaultModel)}
                  </p>
                )}
                {CONFIG_PACKAGE_CATEGORIES.filter((id) => id in screen.preview.counts).map((id) => (
                  <fieldset
                    className="min-w-0 overflow-hidden rounded-xl border border-border bg-card"
                    key={id}
                  >
                    <legend className="w-full border-b border-border bg-surface px-3.5 py-2 text-ui-sm font-medium text-foreground">
                      {categoryName(id)} ·{" "}
                      <span className="tabular-nums text-foreground-subtle">
                        {screen.preview.counts[id]}
                      </span>
                    </legend>
                    <div className="divide-y divide-border">
                      {screen.preview.rows
                        .filter((r) => r.category === id)
                        .map((row) => {
                          const rowDisabled = row.status === "same" || row.status === "blocked";
                          return (
                            <label
                              key={row.key}
                              data-testid="config-package-row"
                              data-key={row.key}
                              data-status={row.status}
                              className={
                                "flex items-start gap-2.5 px-3.5 py-2.5 " +
                                (rowDisabled
                                  ? "opacity-75"
                                  : "cursor-pointer transition-colors hover:bg-surface-hover")
                              }
                            >
                              <Checkbox
                                className="mt-0.5 shrink-0"
                                checked={ui.selected.has(rowId(row))}
                                disabled={rowDisabled}
                                onCheckedChange={() => ui.toggle(rowId(row))}
                              />
                              <span className="min-w-0 flex-1 break-words">
                                <span className="flex flex-wrap items-center gap-2">
                                  <span className="text-ui-base text-foreground">
                                    {id === "systemPrompt" ? categoryName(id) : row.name}
                                  </span>
                                  <span
                                    className={
                                      "inline-flex items-center rounded-md px-1.5 py-0.5 text-ui-xs font-medium " +
                                      statusPillClassName(row.status)
                                    }
                                  >
                                    {t("status." + row.status)}
                                  </span>
                                </span>
                                {row.reason && (
                                  <span className="mt-0.5 block text-ui-sm text-foreground-subtle">
                                    {t("reason." + row.reason)}
                                  </span>
                                )}
                                {row.absolutePath && (
                                  <span className="mt-0.5 block text-ui-sm text-foreground-subtle">
                                    {t("absolutePath")}
                                  </span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                    </div>
                  </fieldset>
                ))}
              </>
            )}
            {screen.page === "exported" && (
              <div
                data-testid="config-package-exported"
                className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card"
              >
                {CONFIG_PACKAGE_CATEGORIES.filter((id) => id in screen.counts).map((id) => (
                  <p
                    key={id}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-ui-base"
                  >
                    <span>{categoryName(id)}</span>
                    <span className="font-mono text-ui-sm tabular-nums text-foreground-subtle">
                      {screen.counts[id]}
                    </span>
                  </p>
                ))}
              </div>
            )}
            {screen.page === "imported" && (
              <div data-testid="config-package-imported" className="space-y-3">
                {screen.result.items.length > 0 && (
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {screen.result.items.map((item) => (
                      <div key={rowId(item)} className="space-y-0.5 px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0 break-words text-ui-base text-foreground">
                            {categoryName(item.category)} ·{" "}
                            {item.category === "systemPrompt"
                              ? categoryName(item.category)
                              : (screen.rows.find(
                                  (r) => r.category === item.category && r.key === item.key,
                                )?.name ?? item.key)}
                          </span>
                          <span
                            className={
                              "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-ui-xs font-medium " +
                              statusPillClassName(item.status)
                            }
                          >
                            {t("status." + item.status)}
                          </span>
                        </div>
                        {item.reason && (
                          <p className="text-ui-sm text-foreground-subtle">
                            {t("reason." + item.reason)}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {screen.result.defaultModelSkipped && (
                  <p className="rounded-xl bg-surface px-3.5 py-2.5 text-ui-sm text-foreground-subtle">
                    {t("defaultSkipped")}
                  </p>
                )}
                {screen.result.defaultModelApplied && (
                  <p
                    data-testid="config-package-default-applied"
                    className="rounded-xl bg-success-surface px-3.5 py-2.5 text-ui-sm text-success-surface-foreground"
                  >
                    {t("defaultApplied", screen.result.defaultModelApplied)}
                  </p>
                )}
                {!screen.result.items.length &&
                  !screen.result.defaultModelApplied &&
                  !screen.result.defaultModelSkipped && (
                    <p className="rounded-xl bg-surface px-3.5 py-2.5 text-ui-sm text-foreground-subtle">
                      {t("noSelected")}
                    </p>
                  )}
                <p className="rounded-xl bg-warning-surface px-3.5 py-2.5 text-ui-sm text-warning-surface-foreground">
                  {t("restart")}
                </p>
              </div>
            )}
            {screen.page === "error" && (
              <p
                role="alert"
                className="rounded-xl bg-destructive-surface px-4 py-3 text-ui-sm text-destructive-surface-foreground"
              >
                {t("error." + screen.code)}
              </p>
            )}
          </div>
          <DialogFooter>
            {screen.page === "categories" && (
              <>
                <Button variant="outline" onClick={ui.close}>
                  {intl.formatMessage({ id: "common.cancel" })}
                </Button>
                <Button
                  disabled={!ui.categories.length}
                  data-testid="config-package-next"
                  onClick={ui.confirm}
                >
                  {t("continue")}
                </Button>
              </>
            )}
            {screen.page === "confirm" && (
              <>
                <Button variant="outline" onClick={ui.back}>
                  {t("back")}
                </Button>
                <Button data-testid="config-package-save" onClick={() => void ui.save()}>
                  {t("save")}
                </Button>
              </>
            )}
            {screen.page === "preview" && (
              <>
                <Button variant="outline" onClick={ui.close}>
                  {intl.formatMessage({ id: "common.cancel" })}
                </Button>
                <Button
                  data-testid="config-package-apply"
                  disabled={!ui.selected.size && !defaultModel}
                  onClick={() => void ui.apply()}
                >
                  {defaultModel && !ui.selected.size
                    ? t("applyDefault")
                    : t("apply", { count: ui.selected.size })}
                </Button>
              </>
            )}
            {["exported", "imported", "error"].includes(screen.page) && (
              <Button data-testid="config-package-close" onClick={ui.close}>
                {t("done")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

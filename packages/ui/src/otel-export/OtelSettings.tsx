import { useEffect, useId, useState } from "react";
import {
  normalizeOtelEndpoint,
  OTEL_SIGNALS,
  otelEditSchema,
  type OtelConfig,
  type OtelResult,
  type OtelState,
} from "@zcode/shared/otel-export";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import type { OtelSettingsProps } from "./contract.js";

function useMessages() {
  const { intl } = useZCodeIntl();
  return (name: string, values?: Record<string, string | number>) =>
    intl.formatMessage(
      {
        id: name.startsWith("common.") ? name : "settings.otel" + (name ? "." + name : ""),
      },
      values,
    );
}

export function OtelSettings({ service }: OtelSettingsProps) {
  const t = useMessages();
  const [state, setState] = useState<OtelState>();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState<"storage" | "connection">();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    void service
      .getState()
      .then((next) => {
        if (current) setState(next);
      })
      .catch((reason) => {
        if (!current) return;
        setReadError(
          reason instanceof Error && reason.message.includes("otel.storage")
            ? "storage"
            : "connection",
        );
      });
    return () => {
      current = false;
    };
  }, [service, open, reload]);

  function refresh() {
    setReadError(undefined);
    setState(undefined);
    setReload((value) => value + 1);
  }

  return (
    <SettingsGroupCard>
      <SettingsRow
        searchId="settings.otel"
        label={t("")}
        description={t("description")}
        control={
          <Dialog
            open={open}
            onOpenChange={(next) => {
              if (saving) return;
              if (next) refresh();
              setOpen(next);
            }}
          >
            <span className="text-ui-sm text-foreground-subtle" role="status">
              {readError
                ? t("unavailable")
                : state
                  ? t(state.config.enabled ? "on" : "off")
                  : t("common.loading")}
            </span>
            <DialogTrigger asChild>
              <Button type="button" variant="outline" size="lg">
                {t("configure")}
              </Button>
            </DialogTrigger>
            <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 sm:max-w-lg sm:p-5">
              <DialogHeader className="pr-7">
                <DialogTitle>{t("")}</DialogTitle>
                <DialogDescription>{t("privacy")}</DialogDescription>
              </DialogHeader>
              {readError ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p role="alert" className="text-ui-base text-destructive">
                    {t(readError)}
                  </p>
                  <Button variant="outline" onClick={refresh}>
                    {t("common.retry")}
                  </Button>
                </div>
              ) : open && state ? (
                <Editor
                  service={service}
                  state={state}
                  onReload={refresh}
                  onSaving={setSaving}
                  onClose={() => setOpen(false)}
                  onSaved={(next) => {
                    setState(next);
                    setOpen(false);
                  }}
                />
              ) : (
                <p role="status">{t("common.loading")}</p>
              )}
            </DialogContent>
          </Dialog>
        }
      />
    </SettingsGroupCard>
  );
}

function Editor({
  service,
  state,
  onReload,
  onSaving,
  onClose,
  onSaved,
}: OtelSettingsProps & {
  state: OtelState;
  onReload: () => void;
  onSaving: (busy: boolean) => void;
  onClose: () => void;
  onSaved: (next: OtelState) => void;
}) {
  const t = useMessages();
  const id = useId();
  const [config, setConfig] = useState(state.config);
  const [token, setToken] = useState<string | null>();
  const [busy, setBusy] = useState<"save" | "test">();
  const [error, setError] = useState<string>();
  const [results, setResults] = useState<OtelResult[]>([]);
  const sameEndpoint = normalizeOtelEndpoint(config.endpoint) === state.config.endpoint;
  const keepingToken = state.hasToken && sameEndpoint && token === undefined;
  function resetFeedback() {
    setError(undefined);
    setResults([]);
  }
  function change(patch: Partial<OtelConfig>) {
    resetFeedback();
    setConfig({ ...config, ...patch });
    if (patch.endpoint !== undefined) setToken(undefined);
  }
  async function submit(action: "test" | "save") {
    if (busy) return;
    resetFeedback();
    if (!config.signals.length) {
      setError("noSignals");
      return;
    }
    if (
      (config.enabled || config.endpoint.trim() || action === "test") &&
      !normalizeOtelEndpoint(config.endpoint)
    ) {
      setError("badEndpoint");
      return;
    }
    if (!/^[\w.-]{1,128}$/u.test(config.serviceName.trim())) {
      setError("badName");
      return;
    }
    const edit = otelEditSchema.safeParse({ config, revision: state.revision, token });
    if (!edit.success) {
      setError("invalid");
      return;
    }
    setBusy(action);
    if (action === "save") onSaving(true);
    try {
      if (action === "test") setResults(await service.testConnection(edit.data));
      else onSaved(await service.save(edit.data));
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "";
      const known = ["conflict", "credentials", "invalid", "storage"].find((key) =>
        message.includes("otel." + key),
      );
      // 服务端可能已经写入配置，只是回执未到。保留草稿，由用户重连后确认结果。
      setError(known ?? (action === "save" ? "saveUnconfirmed" : "connection"));
    } finally {
      if (action === "save") onSaving(false);
      setBusy(undefined);
    }
  }
  const labelClass = "block text-ui-base font-medium text-foreground";
  const inputClass = "mt-1.5 font-mono compact-web:text-mobile-input-safe";
  return (
    <form
      className="flex min-h-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit("save");
      }}
    >
      <div className="min-h-0 space-y-4 overflow-y-auto px-0.5">
        <div className="flex items-center justify-between gap-2">
          <label className={labelClass} htmlFor={id + "-enabled"}>
            {t("enabled")}
          </label>
          <Switch
            id={id + "-enabled"}
            checked={config.enabled}
            disabled={!!busy}
            onCheckedChange={(enabled) => change({ enabled })}
          />
        </div>
        <div>
          <label htmlFor={id + "-url"} className={labelClass}>
            {t("endpoint")}
          </label>
          <Input
            id={id + "-url"}
            className={inputClass}
            size="lg"
            value={config.endpoint}
            autoComplete="off"
            aria-invalid={error === "badEndpoint"}
            aria-describedby={id + "-url-help"}
            disabled={!!busy}
            spellCheck={false}
            placeholder="http://127.0.0.1:4318"
            onChange={(event) => change({ endpoint: event.currentTarget.value })}
          />
          <p className="mt-1 text-ui-sm text-foreground-subtle" id={id + "-url-help"}>
            {t("endpointHint")}
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={id + "-name"} className={labelClass}>
              {t("name")}
            </label>
            <Input
              id={id + "-name"}
              className={inputClass}
              size="lg"
              value={config.serviceName}
              disabled={!!busy}
              aria-invalid={error === "badName"}
              spellCheck={false}
              onChange={(event) => change({ serviceName: event.currentTarget.value })}
            />
          </div>
          <div>
            <label htmlFor={id + "-token"} className={labelClass}>
              {t("token")}
            </label>
            <Input
              id={id + "-token"}
              type="password"
              className={inputClass}
              size="lg"
              autoComplete="new-password"
              placeholder={keepingToken ? t("saved") : t("optional")}
              value={token ?? ""}
              disabled={!!busy}
              onChange={(event) => {
                resetFeedback();
                setToken(event.currentTarget.value || undefined);
              }}
            />
            {state.hasToken && sameEndpoint && !token ? (
              <Button
                type="button"
                variant="link"
                size="xs"
                className="mt-1 h-auto px-0"
                disabled={!!busy}
                onClick={() => {
                  resetFeedback();
                  setToken(keepingToken ? null : undefined);
                }}
              >
                {t(keepingToken ? "remove" : "restore")}
              </Button>
            ) : null}
            {state.hasToken && !sameEndpoint ? (
              <p className="mt-1 text-ui-sm text-foreground-subtle">{t("changed")}</p>
            ) : null}
          </div>
        </div>
        <fieldset disabled={!!busy} className="min-w-0 space-y-2">
          <legend className={labelClass}>{t("signals")}</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {OTEL_SIGNALS.map((signal) => (
              <label key={signal} className="flex cursor-pointer items-center gap-2 text-ui-base">
                <Checkbox
                  checked={config.signals.includes(signal)}
                  disabled={!!busy}
                  onCheckedChange={(checked) =>
                    change({
                      signals: OTEL_SIGNALS.filter((s) =>
                        s === signal ? checked === true : config.signals.includes(s),
                      ),
                    })
                  }
                />
                {t(signal)}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex cursor-pointer items-center gap-2 text-ui-base">
          <Checkbox
            disabled={!!busy}
            checked={config.includeModel}
            onCheckedChange={(checked) => change({ includeModel: checked === true })}
          />
          {t("includeModel")}
        </label>
        {results.length > 0 ? (
          <ul aria-live="polite" className="space-y-1 rounded-lg bg-surface px-3 py-2 text-ui-sm">
            {results.map(({ result, signal, status }) => (
              <li key={signal} className="flex items-baseline justify-between gap-3">
                <span>{t(signal)}</span>
                <span className={result === "ok" ? "text-foreground" : "text-destructive"}>
                  {result === "http"
                    ? t(status === 401 || status === 403 ? "auth" : "http", { status: status ?? 0 })
                    : t(result)}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {error ? (
          <div role="alert" className="text-ui-base text-destructive">
            {t(error)}
            {error === "conflict" ? (
              <Button type="button" variant="link" onClick={onReload}>
                {t("reload")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button
          type="button"
          variant="outline"
          disabled={!!busy}
          onClick={() => void submit("test")}
        >
          {t(busy === "test" ? "testing" : "test")}
        </Button>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button type="button" variant="ghost" disabled={busy === "save"} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" disabled={!!busy}>
            {t(busy === "save" ? "common.saving" : "common.save")}
          </Button>
        </div>
      </div>
    </form>
  );
}

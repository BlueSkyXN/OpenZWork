import { useEffect, useId, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  langfuseProjectIdSchema,
  normalizeOtelEndpoint,
  OTEL_SIGNALS,
  otelConfigSchema,
  otelEditSchema,
  requiresOtelHttpConsent,
  sameOtelTarget,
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
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group.js";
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
        controlLayout="wide"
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
            <span
              className={
                readError
                  ? "inline-flex items-center rounded-md bg-destructive-surface px-2 py-0.5 text-ui-xs font-medium text-destructive-surface-foreground"
                  : state?.config.enabled
                    ? "inline-flex items-center rounded-md bg-success-surface px-2 py-0.5 text-ui-xs font-medium text-success-surface-foreground"
                    : "inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle"
              }
              role="status"
            >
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
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground">
                  <p role="alert">{t(readError)}</p>
                  <Button variant="outline" size="sm" onClick={refresh}>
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
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-lg bg-surface px-3 py-4 text-ui-sm text-foreground-subtle"
                >
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                  <span>{t("common.loading")}</span>
                </div>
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
  // 只保留另一个目标的非敏感草稿。切换回来时恢复原地址和信号，凭据始终只属于当前目标。
  const [otherTarget, setOtherTarget] = useState<
    Pick<OtelConfig, "endpoint" | "signals" | "langfuse">
  >(() =>
    state.config.langfuse
      ? { endpoint: "", signals: otelConfigSchema.parse({}).signals, langfuse: undefined }
      : { endpoint: "", signals: ["traces"], langfuse: { projectId: "" } },
  );
  const [token, setToken] = useState<string | null>();
  const [discardedToken, setDiscardedToken] = useState(false);
  const [busy, setBusy] = useState<"save" | "test">();
  const [error, setError] = useState<string>();
  const [results, setResults] = useState<OtelResult[]>([]);
  const feedback = useRef<HTMLDivElement>(null);
  const sameTarget = sameOtelTarget(config, state.config);
  const keepingToken = state.hasToken && sameTarget && token === undefined;
  const direct = !!config.langfuse;
  const needsHttpConsent = requiresOtelHttpConsent(config.endpoint, config.langfuse);
  useEffect(() => {
    if (error || results.length) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [error, results]);
  function resetFeedback() {
    setError(undefined);
    setResults([]);
  }
  function change(patch: Partial<OtelConfig>) {
    resetFeedback();
    const next = { ...config, ...patch };
    if (("endpoint" in patch || "langfuse" in patch) && !sameOtelTarget(config, next)) {
      // HTTP 确认只属于当前目标，切换草稿或改项目时不能沿用。
      delete next.allowInsecureHttp;
      if (token) setDiscardedToken(true);
      setToken(undefined);
    }
    setConfig(next);
  }
  function switchTarget() {
    const { endpoint, signals, langfuse } = config;
    setOtherTarget({ endpoint, signals, langfuse });
    change(otherTarget);
  }
  async function submit(action: "test" | "save") {
    if (busy) return;
    resetFeedback();
    if (!config.signals.length) {
      setError("noSignals");
      return;
    }
    if (
      (direct || config.enabled || config.endpoint.trim() || action === "test") &&
      !normalizeOtelEndpoint(config.endpoint, config.langfuse)
    ) {
      setError("badEndpoint");
      return;
    }
    if (config.langfuse && !langfuseProjectIdSchema.safeParse(config.langfuse.projectId).success) {
      setError("badProject");
      return;
    }
    if (needsHttpConsent && !config.allowInsecureHttp && (config.enabled || action === "test")) {
      setError("needHttpConsent");
      return;
    }
    if (direct && (config.enabled || action === "test") && !token && !keepingToken) {
      setError("needSecret");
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
  const serviceNameField = (
    <div className={direct ? "min-w-0 sm:col-span-2" : "min-w-0"}>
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
  );
  return (
    <form
      className="flex min-h-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit("save");
      }}
    >
      <div className="min-h-0 space-y-4 overflow-y-auto p-1">
        <div className="flex items-center justify-between gap-2">
          <label className={labelClass} htmlFor={id + "-enabled"}>
            {t("enabled")}
          </label>
          {/* 右侧留足 12px 点击区域，避免 Switch 的伪元素撑出横向滚动。 */}
          <Switch
            className="mr-2"
            id={id + "-enabled"}
            checked={config.enabled}
            disabled={!!busy}
            onCheckedChange={(enabled) => change({ enabled })}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span id={id + "-target"} className={labelClass}>
            {t("target")}
          </span>
          <RadioGroup
            aria-labelledby={id + "-target"}
            className="flex flex-wrap gap-x-5 gap-y-2"
            value={direct ? "langfuse" : "collector"}
            onValueChange={switchTarget}
            disabled={!!busy}
          >
            <label className="flex cursor-pointer items-center gap-2">
              <RadioGroupItem value="collector" /> Collector
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <RadioGroupItem value="langfuse" /> Langfuse
            </label>
          </RadioGroup>
        </div>
        <div>
          <label htmlFor={id + "-url"} className={labelClass}>
            {t(direct ? "instance" : "endpoint")}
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
            placeholder={direct ? "https://lf.example.org" : "http://127.0.0.1:4318"}
            onChange={(event) => change({ endpoint: event.currentTarget.value })}
          />
          <p className="mt-1 text-ui-sm text-foreground-subtle" id={id + "-url-help"}>
            {t(direct ? "instanceHint" : "endpointHint")}
          </p>
        </div>
        {needsHttpConsent && (
          <div className="space-y-1 rounded-xl bg-warning-surface px-3 py-2 text-warning-surface-foreground">
            <label className="flex cursor-pointer items-start gap-2 text-ui-base font-medium">
              <Checkbox
                className="mt-0.5"
                checked={config.allowInsecureHttp === true}
                disabled={!!busy}
                aria-invalid={error === "needHttpConsent"}
                aria-describedby={id + "-http-warning"}
                onCheckedChange={(checked) => change({ allowInsecureHttp: checked === true })}
              />
              {t("allowHttp")}
            </label>
            <p id={id + "-http-warning"} className="pl-6 text-ui-sm">
              {t("httpWarning")}
            </p>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {config.langfuse && (
            <div className="min-w-0">
              <label htmlFor={id + "-project"} className={labelClass}>
                {t("project")}
              </label>
              <Input
                id={id + "-project"}
                className={inputClass}
                size="lg"
                autoComplete="off"
                spellCheck={false}
                value={config.langfuse.projectId}
                disabled={!!busy}
                aria-invalid={error === "badProject"}
                onChange={(event) => change({ langfuse: { projectId: event.currentTarget.value } })}
              />
            </div>
          )}
          {!direct && serviceNameField}
          <div className="min-w-0">
            <label htmlFor={id + "-token"} className={labelClass}>
              {direct ? "Secret Key" : t("token")}
            </label>
            <Input
              id={id + "-token"}
              type="password"
              className={inputClass}
              size="lg"
              autoComplete="new-password"
              aria-invalid={error === "needSecret"}
              placeholder={keepingToken ? t("saved") : direct ? undefined : t("optional")}
              value={token ?? ""}
              disabled={!!busy}
              onChange={(event) => {
                resetFeedback();
                setDiscardedToken(false);
                setToken(event.currentTarget.value || undefined);
              }}
            />
            {state.hasToken && sameTarget && !token ? (
              <Button
                type="button"
                variant="link"
                size="xs"
                className="mt-1 h-auto max-w-full whitespace-normal px-0 text-left"
                disabled={!!busy}
                onClick={() => {
                  resetFeedback();
                  setToken(keepingToken ? null : undefined);
                }}
              >
                {keepingToken
                  ? t(direct ? "removeKey" : "remove")
                  : t(direct ? "restoreKey" : "restore")}
              </Button>
            ) : null}
            {!token && !keepingToken && (discardedToken || (state.hasToken && !sameTarget)) ? (
              <p role="status" className="mt-1 text-ui-sm text-foreground-subtle">
                {t("changed")}
              </p>
            ) : null}
          </div>
          {direct && serviceNameField}
        </div>
        <div className="space-y-3 border-t border-border pt-4">
          {!direct && (
            <fieldset disabled={!!busy} className="min-w-0 space-y-2">
              <legend className={labelClass}>{t("signals")}</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {OTEL_SIGNALS.map((signal) => (
                  <label
                    key={signal}
                    className="flex cursor-pointer items-center gap-2 text-ui-base"
                  >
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
          )}
          <label className="flex cursor-pointer items-center gap-2 text-ui-base">
            <Checkbox
              disabled={!!busy}
              checked={config.includeModel}
              onCheckedChange={(checked) => change({ includeModel: checked === true })}
            />
            {t("includeModel")}
          </label>
        </div>
        {(error || results.length > 0) && (
          <div ref={feedback} className="space-y-2">
            {results.length > 0 ? (
              <ul
                aria-live="polite"
                className="space-y-1 rounded-xl border border-border bg-surface px-3 py-2.5 text-ui-sm"
              >
                {results.map(({ result, signal, status }) => (
                  <li key={signal} className="flex items-baseline justify-between gap-3">
                    <span>{t(signal)}</span>
                    <span
                      className={
                        result === "ok"
                          ? "font-medium text-success"
                          : "font-medium text-destructive"
                      }
                    >
                      {result === "http"
                        ? t(status === 401 || status === 403 ? "auth" : "http", {
                            status: status ?? 0,
                          })
                        : t(result)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {error ? (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-2 rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
              >
                <span className="min-w-0 flex-1">{t(error)}</span>
                {error === "conflict" ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0"
                    onClick={onReload}
                  >
                    {t("reload")}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={!!busy}
          onClick={() => void submit("test")}
        >
          {t(busy === "test" ? "testing" : "test")}
        </Button>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            size="lg"
            disabled={busy === "save"}
            onClick={onClose}
          >
            {t("common.cancel")}
          </Button>
          <Button type="submit" size="lg" disabled={!!busy}>
            {t(busy === "save" ? "common.saving" : "common.save")}
          </Button>
        </div>
      </div>
    </form>
  );
}

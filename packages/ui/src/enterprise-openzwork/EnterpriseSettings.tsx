import { useState } from "react";
import { Building2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog.js";
import type { ActionProps, EnterpriseSettingsProps } from "./contract.js";
import { EnterpriseResources } from "./EnterpriseResources.js";
import { Contribute } from "./Contribute.js";
import { useEnterpriseMessage, useEnterpriseSync, errorText } from "./useEnterpriseSync.js";

export function EnterpriseSettings({ service }: EnterpriseSettingsProps) {
  const t = useEnterpriseMessage();
  const { state, busy, notice, issue, run } = useEnterpriseSync(service);
  const [exitTarget, setExitTarget] = useState<string>();
  const current = state?.current;
  const error = issue ?? state?.lastError;
  return (
    <div className="flex min-w-0 flex-col gap-5 text-ui-base text-foreground">
      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-destructive"
        >
          {errorText(t, error)}
          {!state && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => service.getState())}
            >
              {t("retry")}
            </Button>
          )}
        </div>
      ) : null}
      {notice && (
        <p role="status" className="text-ui-sm text-foreground-subtle">
          {t(notice)}
        </p>
      )}
      {!state && !error ? <p role="status">{t("loading")}</p> : null}
      {state && (!current || !state.enabled) && <Connect service={service} run={run} busy={busy} />}
      {state?.enabled && current && (
        <>
          <section className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="flex min-w-0 items-center gap-3">
                <Building2 className="size-5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                <div className="min-w-0">
                  <h3
                    data-testid="enterprise-source-name"
                    className="break-words text-ui-lg font-medium"
                  >
                    {current.name}
                  </h3>
                  <p className="break-all text-ui-sm text-foreground-subtle">{state.url}</p>
                  <p
                    className="break-all text-ui-sm text-foreground-subtle"
                    title={current.revision}
                  >
                    {t("revision", {
                      revision:
                        current.revision.length > 24
                          ? current.revision.slice(0, 12) + "…"
                          : current.revision,
                    })}
                  </p>
                </div>
              </div>
              <Button
                variant="outline"
                disabled={busy}
                data-testid="enterprise-sync"
                onClick={() => void run(() => service.sync(), "synced")}
              >
                <RefreshCw aria-hidden="true" className={busy ? "animate-spin" : undefined} />
                {t("sync")}
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-ui-sm text-foreground-subtle">
              <span>
                {t("last", {
                  time: state.lastSuccessAt
                    ? new Date(state.lastSuccessAt).toLocaleString()
                    : t("never"),
                })}
              </span>
              <span>{t("interval", { minutes: Math.ceil(current.syncInterval / 60) })}</span>
            </div>
            {current.canReport && (
              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div>
                  <p className="font-medium">{t("reports")}</p>
                  <p className="mt-1 text-ui-sm text-foreground-subtle">{t("reportScope")}</p>
                  {state.reportError && (
                    <p role="alert" className="text-ui-sm text-destructive">
                      {t("reportFailure")} {errorText(t, state.reportError)}
                    </p>
                  )}
                </div>
                <Switch
                  aria-label={t("reports")}
                  disabled={busy}
                  checked={state.reportEnabled}
                  onCheckedChange={(enabled) =>
                    void run(() => service.setReporting(enabled, current.connectionId))
                  }
                />
              </div>
            )}
          </section>
          <EnterpriseResources
            key={current.connectionId}
            service={service}
            state={state}
            current={current}
            busy={busy}
            run={run}
          />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            {current.canContribute && (
              <Contribute
                key={current.connectionId}
                service={service}
                current={current}
                busy={busy}
                run={run}
              />
            )}
            <Button
              variant="ghost"
              className="ml-auto"
              disabled={busy}
              data-testid="enterprise-disconnect"
              onClick={() => setExitTarget(current.connectionId)}
            >
              {t("disconnect")}
            </Button>
          </div>
          <Dialog
            open={exitTarget === current.connectionId}
            onOpenChange={(open) => {
              if (!open) setExitTarget(undefined);
            }}
          >
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>{t("exitTitle", { name: current.name })}</DialogTitle>
                <DialogDescription>{t("exitHint")}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setExitTarget(undefined)}>
                  {t("cancel")}
                </Button>
                <Button
                  variant="destructive"
                  data-testid="enterprise-confirm-disconnect"
                  disabled={busy}
                  onClick={() => {
                    setExitTarget(undefined);
                    void run(() => service.disconnect(current.connectionId));
                  }}
                >
                  {t("disconnect")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}

function Connect({ service, busy, run }: ActionProps) {
  const t = useEnterpriseMessage();
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  return (
    <form
      className="flex max-w-xl flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!url.trim() || busy) return;
        void run(() =>
          service.connect({
            url: url.trim(),
            ...(token.trim() ? { token: token.trim() } : {}),
            reportEnabled: false,
          }),
        );
        setToken("");
      }}
    >
      <div className="flex items-start gap-3">
        <Building2 className="mt-0.5 size-5 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <div>
          <h3 className="font-medium">{t("connectTitle")}</h3>
          <p className="mt-1 text-ui-sm leading-relaxed text-foreground-subtle">{t("intro")}</p>
        </div>
      </div>
      <label className="flex flex-col gap-2">
        <span className="font-medium">{t("url")}</span>
        <Input
          data-testid="enterprise-url"
          required
          type="url"
          autoComplete="off"
          spellCheck={false}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          disabled={busy}
          placeholder="https://example.org/openzwork/manifest.json"
        />
      </label>
      <label className="flex flex-col gap-2">
        <span className="font-medium">{t("token")}</span>
        <Input
          type="password"
          name="enterprise-access"
          autoComplete="new-password"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          disabled={busy}
        />
        <span className="text-ui-sm text-foreground-subtle">{t("tokenHint")}</span>
      </label>
      <div>
        <Button type="submit" data-testid="enterprise-connect" disabled={!url.trim() || busy}>
          {t(busy ? "connecting" : "connect")}
        </Button>
      </div>
    </form>
  );
}

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type {
  IZbotGrantService,
  ZbotGrantOverview,
  ZbotGrantTarget,
} from "@/zbot-openzwork/contract.js";

const targetKey = (target: ZbotGrantTarget) => target.kind + "/" + target.id;

export function ZbotGrantForm({ service }: { service: IZbotGrantService }) {
  const { intl, locale } = useZCodeIntl();
  const [state, setState] = useState<ZbotGrantOverview>();
  const [selected, select] = useState("");
  const [until, setUntil] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    void service.list().then(
      (value) => {
        if (current) {
          setState(value);
          setFailed(false);
        }
      },
      (error) => {
        logger.warn("[zbot] grant settings unavailable", error);
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [service, refresh]);
  const save = async (operation: () => Promise<ZbotGrantOverview>) => {
    if (busy) return;
    setBusy(true);
    try {
      setState(await operation());
      select("");
      setUntil("");
      setConfirm(undefined);
      setFailed(false);
    } catch (error) {
      logger.warn("[zbot] grant change failed", error);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const t = (id: string) => intl.formatMessage({ id });
  const candidates =
    state?.targets.filter(
      (target) => !state.grants.some((g) => targetKey(g.target) === targetKey(target)),
    ) ?? [];
  const target = candidates.find((t) => targetKey(t) === selected);
  const expiresAt = until ? new Date(until).getTime() : null;
  const source = state?.sourceSessionId;
  return (
    <div className="grid gap-3">
      {failed && (
        <p role="alert">
          {t("zbot.grant.failed")}{" "}
          <Button variant="outline" onClick={() => setRefresh((x) => x + 1)}>
            {t("zbot.auto.retry")}
          </Button>
        </p>
      )}
      {state && !source && <p>{t("zbot.grant.start")}</p>}
      {source && (
        <>
          <label className="grid gap-1">
            {t("zbot.grant.target")}
            <select
              data-testid="zbot-grant-target"
              value={selected}
              disabled={busy}
              onChange={(event) => select(event.target.value)}
              className="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-foreground"
            >
              <option value="">{t("zbot.grant.choose")}</option>
              {candidates.map((target) => (
                <option key={targetKey(target)} value={targetKey(target)}>
                  {target.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            {t("zbot.grant.expires")}
            <Input
              type="datetime-local"
              value={until}
              disabled={busy}
              onChange={(e) => setUntil(e.target.value)}
            />
          </label>
          <Button
            data-testid="zbot-grant-add"
            disabled={busy || !target || (expiresAt !== null && !(expiresAt > Date.now()))}
            onClick={() =>
              target &&
              void save(() =>
                service.allow({
                  sourceSessionId: source,
                  kind: target.kind,
                  targetId: target.id,
                  expiresAt,
                }),
              )
            }
          >
            {t("zbot.grant.allow")}
          </Button>
          <ul className="grid gap-2">
            {state.grants.map((grant) => (
              <li key={grant.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 break-words">
                  {grant.target.name}
                  {grant.expiresAt !== null && (
                    <> · {new Date(grant.expiresAt).toLocaleString(locale)}</>
                  )}
                </span>
                <Button
                  data-testid="zbot-grant-revoke"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirm(grant.id)}
                >
                  {t("zbot.grant.revoke")}
                </Button>
              </li>
            ))}
          </ul>
          {confirm && (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open && !busy) setConfirm(undefined);
              }}
            >
              <DialogContent>
                <DialogTitle>
                  {intl.formatMessage(
                    { id: "zbot.grant.confirm" },
                    { name: state.grants.find((g) => g.id === confirm)?.target.name ?? "" },
                  )}
                </DialogTitle>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" disabled={busy} onClick={() => setConfirm(undefined)}>
                    {t("common.cancel")}
                  </Button>
                  <Button
                    data-testid="zbot-grant-confirm"
                    disabled={busy}
                    onClick={() =>
                      void save(() => service.revoke({ sourceSessionId: source, id: confirm }))
                    }
                  >
                    {t("zbot.grant.revoke")}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          )}
        </>
      )}
    </div>
  );
}

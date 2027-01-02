import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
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
  const fieldId = useId();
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
    <div className="flex flex-col gap-4">
      {failed && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
        >
          <span>{t("zbot.grant.failed")}</span>
          <Button variant="outline" size="sm" onClick={() => setRefresh((x) => x + 1)}>
            {t("zbot.auto.retry")}
          </Button>
        </div>
      )}
      {state && !source && (
        <p className="rounded-lg bg-surface px-3 py-2.5 text-ui-sm text-foreground-subtle">
          {t("zbot.grant.start")}
        </p>
      )}
      {source && (
        <>
          {/* 修复原因：原生下拉框在桌面暗色主题下弹出层风格割裂且未遵循输入框尺寸规范，改用 Radix Select。 */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${fieldId}-target`}>{t("zbot.grant.target")}</Label>
            <Select value={selected} onValueChange={select} disabled={busy}>
              <SelectTrigger
                id={`${fieldId}-target`}
                data-testid="zbot-grant-target"
                size="lg"
                className="w-full"
              >
                <SelectValue placeholder={t("zbot.grant.choose")} />
              </SelectTrigger>
              <SelectContent>
                {candidates.map((candidate) => {
                  const key = targetKey(candidate);
                  return (
                    <SelectItem
                      key={key}
                      value={key}
                      data-testid="zbot-grant-target-option"
                      data-value={key}
                    >
                      {candidate.name}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${fieldId}-expires`}>{t("zbot.grant.expires")}</Label>
            <Input
              id={`${fieldId}-expires`}
              size="lg"
              className="font-mono tabular-nums compact-web:text-mobile-input-safe"
              type="datetime-local"
              value={until}
              disabled={busy}
              onChange={(e) => setUntil(e.target.value)}
            />
          </div>
          <div className="flex justify-end">
            <Button
              size="lg"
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
          </div>
          {state.grants.length > 0 && (
            <ul className="divide-y divide-border rounded-xl border border-border bg-surface/50">
              {state.grants.map((grant) => (
                <li
                  key={grant.id}
                  className="flex items-center justify-between gap-3 px-3 py-2.5 text-ui-base"
                >
                  <span className="min-w-0 break-words text-foreground">
                    {grant.target.name}
                    {grant.expiresAt !== null && (
                      <span className="text-ui-sm text-foreground-subtle tabular-nums">
                        {" · "}
                        {new Date(grant.expiresAt).toLocaleString(locale)}
                      </span>
                    )}
                  </span>
                  <Button
                    data-testid="zbot-grant-revoke"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => setConfirm(grant.id)}
                  >
                    {t("zbot.grant.revoke")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {confirm && (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open && !busy) setConfirm(undefined);
              }}
            >
              <DialogContent>
                <DialogHeader className="pr-7">
                  <DialogTitle>
                    {intl.formatMessage(
                      { id: "zbot.grant.confirm" },
                      { name: state.grants.find((g) => g.id === confirm)?.target.name ?? "" },
                    )}
                  </DialogTitle>
                </DialogHeader>
                <DialogFooter>
                  <Button variant="outline" disabled={busy} onClick={() => setConfirm(undefined)}>
                    {t("common.cancel")}
                  </Button>
                  <Button
                    variant="destructive"
                    data-testid="zbot-grant-confirm"
                    disabled={busy}
                    onClick={() =>
                      void save(() => service.revoke({ sourceSessionId: source, id: confirm }))
                    }
                  >
                    {t("zbot.grant.revoke")}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
        </>
      )}
    </div>
  );
}

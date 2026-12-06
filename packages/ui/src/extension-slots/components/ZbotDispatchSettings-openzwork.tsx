import { useEffect, useId, useState } from "react";
import type {
  ZbotDispatchScope,
  ZbotDispatchSettings as Settings,
} from "@zcode/shared/extension-host";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectRichItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import {
  ZbotCard,
  ZbotField,
  ZbotRow,
  ZbotRowText,
  ZbotStatus,
  ZbotSubsection,
  zbotErrorMessage,
  type ZbotStatusMessage,
} from "./ZbotSettingsParts-openzwork.js";

const ACTION_LABEL_IDS: Record<ZbotDispatchScope["action"], string> = {
  sendToSession: "zbot.settings.dispatch.action.sendToSession",
  createSession: "zbot.settings.dispatch.action.createSession",
};

export function ZbotDispatchSettings() {
  const service = useOptionalBaseWorkspaceServices()?.zbotDesktopService;
  const { intl } = useZCodeIntl();
  const id = useId();
  const [settings, setSettings] = useState<Settings>();
  const [action, setAction] = useState<ZbotDispatchScope["action"]>("sendToSession");
  const [target, setTarget] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ZbotStatusMessage | null>(null);
  useEffect(() => {
    let active = true;
    void service?.dispatchSettings().then(
      (value) => {
        if (active) setSettings(value);
      },
      (err: Error) => {
        if (active) setMessage(zbotErrorMessage(err));
      },
    );
    return () => {
      active = false;
    };
  }, [service]);
  async function save(jobs: ZbotDispatchScope[]) {
    if (!service || !settings?.sourceId || busy) return;
    setBusy(true);
    try {
      setSettings(
        await service.dispatchSettings({
          sourceId: settings.sourceId,
          revision: settings.revision,
          jobs,
        }),
      );
      setTarget("");
      setPrompt("");
      setMessage({ text: intl.formatMessage({ id: "zbot.settings.saved" }), error: false });
    } catch (e) {
      setMessage(zbotErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const candidates = action === "createSession" ? settings?.projects : settings?.sessions;
  const targetName = (job: ZbotDispatchScope) =>
    (job.action === "createSession" ? settings?.projects : settings?.sessions)?.find(
      (t) => t.id === job.target,
    )?.name ?? job.target;
  const status = <ZbotStatus message={message} data-zbot-dispatch-status />;
  return (
    <ZbotSubsection
      headingId={id}
      title={intl.formatMessage({ id: "zbot.settings.dispatch.title" })}
      description={intl.formatMessage({ id: "zbot.settings.dispatch.description" })}
    >
      {settings?.sourceId ? (
        <>
          <ZbotCard>
            {settings.jobs.length === 0 ? (
              <ZbotRow>
                <p className="text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({ id: "zbot.settings.dispatch.empty" })}
                </p>
              </ZbotRow>
            ) : (
              settings.jobs.map((job, index) => (
                <ZbotRow key={JSON.stringify(job)}>
                  <ZbotRowText
                    title={targetName(job)}
                    meta={
                      <span className="line-clamp-2" title={job.prompt}>
                        {intl.formatMessage({ id: ACTION_LABEL_IDS[job.action] })}
                        {job.prompt ? " · " + job.prompt : ""}
                      </span>
                    }
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={intl.formatMessage(
                      { id: "zbot.settings.dispatch.revokeLabel" },
                      { target: targetName(job) },
                    )}
                    onClick={() => void save(settings.jobs.filter((_, i) => i !== index))}
                  >
                    {intl.formatMessage({ id: "zbot.settings.dispatch.revoke" })}
                  </Button>
                </ZbotRow>
              ))
            )}
          </ZbotCard>
          <form
            className="grid min-w-0 gap-3"
            aria-labelledby={id}
            onSubmit={(event) => {
              event.preventDefault();
              if (!target) return;
              const job = { action, target, ...(prompt.trim() ? { prompt: prompt.trim() } : {}) };
              void save([
                ...settings.jobs.filter((row) => JSON.stringify(row) !== JSON.stringify(job)),
                job,
              ]);
            }}
          >
            <div className="grid min-w-0 gap-3 md:grid-cols-2">
              <ZbotField
                label={intl.formatMessage({ id: "zbot.settings.dispatch.action" })}
                htmlFor={id + "-action"}
              >
                <Select
                  value={action}
                  onValueChange={(value) => {
                    setAction(value as ZbotDispatchScope["action"]);
                    setTarget("");
                  }}
                >
                  <SelectTrigger id={id + "-action"} size="lg" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {(["sendToSession", "createSession"] as const).map((value) => (
                      <SelectItem key={value} value={value}>
                        {intl.formatMessage({ id: ACTION_LABEL_IDS[value] })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </ZbotField>
              <ZbotField
                label={intl.formatMessage({ id: "zbot.settings.dispatch.target" })}
                htmlFor={id + "-target"}
              >
                <Select value={target} onValueChange={setTarget} disabled={!candidates?.length}>
                  <SelectTrigger
                    id={id + "-target"}
                    name="zbotDispatchSession"
                    size="lg"
                    className="w-full"
                  >
                    <SelectValue
                      placeholder={intl.formatMessage({
                        id: "zbot.settings.dispatch.targetPlaceholder",
                      })}
                    />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {candidates?.map((row) =>
                      action === "sendToSession" ? (
                        // 会话标题可能重名，下一行给出会话 ID 区分；触发器只显示标题。
                        <SelectRichItem
                          key={row.id}
                          value={row.id}
                          data-value={row.id}
                          title={row.name}
                          description={<span className="font-mono">{row.id}</span>}
                        />
                      ) : (
                        <SelectItem key={row.id} value={row.id} data-value={row.id}>
                          {row.name}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </ZbotField>
            </div>
            <ZbotField
              label={intl.formatMessage({ id: "zbot.settings.dispatch.prompt" })}
              hint={intl.formatMessage({ id: "zbot.settings.dispatch.promptHint" })}
              htmlFor={id + "-prompt"}
            >
              <SettingsFormTextarea
                id={id + "-prompt"}
                value={prompt}
                maxLength={16000}
                onChange={(e) => setPrompt(e.currentTarget.value)}
              />
            </ZbotField>
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-3">
              {status}
              <Button type="submit" name="saveZbotDispatch" disabled={busy || !target}>
                {intl.formatMessage({ id: "zbot.settings.dispatch.submit" })}
              </Button>
            </div>
          </form>
        </>
      ) : (
        <>
          {settings ? (
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "zbot.settings.dispatch.needsCore" })}
            </p>
          ) : null}
          {status}
        </>
      )}
    </ZbotSubsection>
  );
}

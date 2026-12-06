import { useEffect, useId, useState } from "react";
import type {
  ZbotDispatchScope,
  ZbotDispatchSettings as Settings,
} from "@zcode/shared/extension-host";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";

export function ZbotDispatchSettings() {
  const service = useOptionalBaseWorkspaceServices()?.zbotDesktopService;
  const zh = useZCodeIntl().locale.startsWith("zh");
  const id = useId();
  const [settings, setSettings] = useState<Settings>();
  const [action, setAction] = useState<ZbotDispatchScope["action"]>("sendToSession");
  const [target, setTarget] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    void service?.dispatchSettings().then(
      (value) => {
        if (active) setSettings(value);
      },
      (err: Error) => {
        if (active) setMessage(err.message);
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
      setMessage(zh ? "已保存" : "Saved");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const candidates = action === "createSession" ? settings?.projects : settings?.sessions;
  return (
    <section className="mt-4 grid gap-2">
      <h4 id={id} className="text-ui-base font-medium">
        {zh ? "派工前确认" : "Dispatch approval"}
      </h4>
      {settings?.sourceId && (
        <>
          <p className="text-ui-sm text-foreground-subtle">
            {zh
              ? "核心 Zbot 可向下列已授权目标自动派工。其他派工沿用会话的确认设置。"
              : "Zbot can dispatch automatically to the targets you authorize here. Other work follows session approval settings."}
          </p>
          <ul className="grid gap-1">
            {settings.jobs.map((job, index) => (
              <li key={JSON.stringify(job)} className="flex items-center gap-2">
                <span className="min-w-0 break-words">
                  {(job.action === "createSession" ? settings.projects : settings.sessions).find(
                    (t) => t.id === job.target,
                  )?.name ?? job.target}
                  {job.prompt && " · " + job.prompt}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void save(settings.jobs.filter((_, i) => i !== index))}
                >
                  {zh ? "撤回" : "Revoke"}
                </Button>
              </li>
            ))}
          </ul>
          <form
            className="grid gap-2"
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
            <label htmlFor={id + "-action"}>{zh ? "派工方式" : "Action"}</label>
            <select
              id={id + "-action"}
              value={action}
              onChange={(e) => {
                setAction(e.currentTarget.value as ZbotDispatchScope["action"]);
                setTarget("");
              }}
            >
              <option value="sendToSession">{zh ? "续办已有会话" : "Continue a session"}</option>
              <option value="createSession">{zh ? "在项目中新建" : "Create in a project"}</option>
            </select>
            <label htmlFor={id + "-target"}>{zh ? "授权目标" : "Authorized target"}</label>
            <select
              id={id + "-target"}
              name="zbotDispatchSession"
              required
              value={target}
              onChange={(e) => setTarget(e.currentTarget.value)}
            >
              <option value="">{zh ? "请选择" : "Select a target"}</option>
              {candidates?.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name} · {row.id}
                </option>
              ))}
            </select>
            <label htmlFor={id + "-prompt"}>
              {zh ? "仅允许此工作要求（可选）" : "Limit to this instruction (optional)"}
            </label>
            <textarea
              id={id + "-prompt"}
              value={prompt}
              maxLength={16000}
              onChange={(e) => setPrompt(e.currentTarget.value)}
            />
            <Button
              type="submit"
              name="saveZbotDispatch"
              size="sm"
              variant="outline"
              disabled={busy || !target}
            >
              {zh ? "授权自动派工" : "Authorize dispatch"}
            </Button>
          </form>
        </>
      )}
      {settings && !settings.sourceId && (
        <p>
          {zh
            ? "先在 Zbot 发送一条消息以建立核心会话。"
            : "Send a message to Zbot to create its core session."}
        </p>
      )}
      <p role="status" data-zbot-dispatch-status>
        {message}
      </p>
    </section>
  );
}

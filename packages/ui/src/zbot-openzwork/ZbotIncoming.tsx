import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronRight, MessagesSquare } from "lucide-react";
import { ZBOT_PLUGIN_ID, ZBOT_DISCUSSION_PREFIX } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { ZbotQuestion } from "./ZbotTimeline.js";
import { useZbotSurface } from "./useZbotWorkspace.js";
import type { ZbotDiscussion } from "./contract.js";

type Incoming = { question: string; replies?: { name: string; answer: string }[] };
export function readIncoming(
  source: { kind: string; pluginId?: string; textOnly?: boolean } | null | undefined,
  text: string,
): Incoming | null {
  if (
    source?.kind !== "extension" ||
    source.pluginId !== ZBOT_PLUGIN_ID ||
    source.textOnly !== true ||
    !text.startsWith(ZBOT_DISCUSSION_PREFIX)
  )
    return null;
  try {
    const item = JSON.parse(text.slice(ZBOT_DISCUSSION_PREFIX.length));
    if (typeof item?.question !== "string" || !item.question.trim()) return null;
    const replies = Array.isArray(item.replies)
      ? item.replies.filter(
          (r: unknown) =>
            r &&
            typeof r === "object" &&
            "name" in r &&
            "answer" in r &&
            typeof r.name === "string" &&
            typeof r.answer === "string",
        )
      : undefined;
    return { question: item.question, replies };
  } catch {
    return null;
  }
}

export function ZbotIncoming({
  message,
  sessionId,
  workspacePath,
  workspaceIdentity,
  commandId,
}: {
  message: Incoming;
  sessionId?: string | null;
  workspacePath?: string | null;
  workspaceIdentity?: string;
  commandId?: string | null;
}) {
  const service = useOptionalServices()?.zbotService;
  const surface = useZbotSurface();
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id: "zbot.discuss." + id });
  const key = JSON.stringify([sessionId, workspaceIdentity, workspacePath, commandId]);
  const [record, setRecord] = useState<{
    key: string;
    service: typeof service;
    origin: ZbotDiscussion["origin"];
  }>();
  useEffect(() => {
    if (!service || !commandId || !sessionId || !workspacePath) return;
    let live = true;
    let revision = 0;
    // 首次投递时收件端可能先于命令回执挂载。来源一经确认便停止订阅，历史消息不随每次请教反复查库。
    const read = () => {
      const request = ++revision;
      void service
        .getDiscussionOrigin({ workspacePath, workspaceIdentity, sessionId }, commandId)
        .then(
          (origin) => {
            if (!live || request !== revision || !origin) return;
            setRecord({ key, service, origin });
            sub?.dispose();
          },
          () => {
            if (live && request === revision) setRecord(undefined);
          },
        );
    };
    const sub = service.onDidChangeDiscussion?.(read);
    read();
    return () => {
      live = false;
      sub?.dispose();
    };
  }, [service, commandId, sessionId, workspacePath, workspaceIdentity, key]);
  const origin = record?.key === key && record.service === service ? record.origin : undefined;
  const title =
    origin &&
    [origin.session.workspacePath.split(/[\\/]/).filter(Boolean).at(-1), origin.title]
      .filter(Boolean)
      .join(" · ");
  return (
    <section
      data-testid="zbot-incoming"
      className="ml-auto my-2 w-fit max-w-[94%] compact-web:mr-4 compact-web:max-w-[calc(100%-2rem)] rounded-xl bg-secondary px-3 py-2 text-ui-base text-foreground [overflow-wrap:anywhere]"
    >
      <header className="mb-1 flex min-w-0 flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle">
        <MessagesSquare className="size-3.5 shrink-0" />
        <span>{t(message.replies?.length ? "summarize" : "incoming")}</span>
        {origin && surface && (
          <Button
            data-testid="zbot-back-source"
            type="button"
            size="sm"
            variant="ghost"
            className="h-auto min-h-7 min-w-0 max-w-full gap-1 px-1 text-ui-sm compact-web:min-h-10"
            title={t("back") + " · " + title}
            aria-label={t("back") + " · " + title}
            onClick={() => void surface.open(origin.session)}
          >
            <span className="truncate">{title || t("back")}</span>
            <ArrowUpRight className="size-3.5 shrink-0" />
          </Button>
        )}
      </header>
      <div className="whitespace-pre-wrap leading-relaxed">
        <ZbotQuestion value={message.question} />
      </div>
      {!!message.replies?.length && (
        <details className="group mt-2 border-t border-border pt-2 text-ui-sm">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-foreground-subtle hover:text-foreground marker:hidden [&::-webkit-details-marker]:hidden">
            <ChevronRight
              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
              aria-hidden="true"
            />
            <span>
              {t("references")} ({message.replies.length})
            </span>
          </summary>
          {message.replies.map((r, i) => (
            <blockquote className="mt-2 whitespace-pre-wrap border-l-2 border-border pl-2" key={i}>
              <b className="block font-medium">{r.name}</b>
              {r.answer}
            </blockquote>
          ))}
        </details>
      )}
    </section>
  );
}

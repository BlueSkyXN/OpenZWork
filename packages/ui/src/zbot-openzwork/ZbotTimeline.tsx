import { useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { MessagesSquare, Quote, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import type { ZbotDiscussion } from "./contract.js";
import { DiscussionContext, discussionKey, useZbotDiscussion } from "./useZbotDiscussion.js";
import { RecipientIcon } from "./ZbotDiscussion.js";

export function ZbotDiscussionProvider({
  children,
  focusLatest,
  ...params
}: Omit<Parameters<typeof useZbotDiscussion>[0], "service"> & {
  children: ReactNode;
  focusLatest: () => void;
}) {
  const services = useOptionalServices();
  const state = useZbotDiscussion({ ...params, service: services?.zbotService });
  // 请教不走普通 sendComposerText。仅本人发出的这一轮首次挂上时间线时调用同一定位动作；
  // 后续回复按原时间线的滚动意图跟随，跨设备历史和手动引用都不触发跳转。
  const localId = state?.submittedId;
  const latestId = state?.history[0]?.requestId;
  const focused = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (localId && latestId === localId && focused.current !== localId) {
      focused.current = localId;
      focusLatest();
    }
  }, [focusLatest, localId, latestId]);
  return <DiscussionContext.Provider value={state}>{children}</DiscussionContext.Provider>;
}

type Anchor = {
  key: string;
  startedAt?: number;
  visibleUserInputs: readonly { createdAt?: number }[];
};
const none = new Map<string, ZbotDiscussion[]>();
const at = (unit: Anchor) => unit.visibleUserInputs[0]?.createdAt ?? unit.startedAt ?? 0;

/** 讨论只参与界面排版。依消息发生时间嵌入已加载的轮次，不改 CLI 行、复制索引或滚动锚点。 */
export function positionDiscussions(
  units: readonly Anchor[],
  tail: Anchor | null,
  history?: readonly ZbotDiscussion[],
) {
  if (!history?.length || !tail) return none;
  const groups = new Map<string, ZbotDiscussion[]>();
  let i = units.length;
  for (const d of history) {
    while (i > 0 && at(units[i] ?? tail) > d.createdAt) i--;
    const key = (units[i] ?? tail).key;
    const group = groups.get(key);
    if (group) group.unshift(d);
    else groups.set(key, [d]);
  }
  return groups;
}
export function useZbotTimeline(units: readonly Anchor[], tail: Anchor | null) {
  const history = useContext(DiscussionContext)?.history;
  return useMemo(() => positionDiscussions(units, tail, history), [units, tail, history]);
}

function Question({ value }: { value: string }) {
  // 兼容旧的正文加逐行引文；普通正文绝不作为 HTML 或 Markdown 指令执行。
  const parts = value.split("\n");
  return (
    <>
      {parts.map((line, index) => {
        if (index > 0 && line.startsWith('{"quote":')) {
          try {
            const ref = JSON.parse(line);
            if (
              typeof ref.quote === "string" &&
              (ref.comment === undefined || typeof ref.comment === "string")
            )
              return (
                <blockquote
                  key={index}
                  className="mt-2 border-l-2 border-border pl-3 text-ui-sm text-foreground-subtle"
                >
                  {ref.quote}
                  {ref.comment && <div>{ref.comment}</div>}
                </blockquote>
              );
          } catch {
            /* 普通文本原样显示 */
          }
        }
        return (
          <span key={index}>
            {index > 0 ? "\n" : ""}
            {line}
          </span>
        );
      })}
    </>
  );
}

export { Question as ZbotQuestion };

export function ZbotTimeline({ records }: { records?: readonly ZbotDiscussion[] }) {
  const state = useContext(DiscussionContext);
  const { intl, locale } = useZCodeIntl();
  if (!state || !records?.length) return null;
  const t = (id: string) => intl.formatMessage({ id: "zbot.discuss." + id });
  return (
    <>
      {records.map((d) => {
        const latest = state.history[0]?.requestId === d.requestId;
        const retry = d.replies.some((r) => r.status === "unknown" || r.status === "sent");
        return (
          <section
            key={d.requestId}
            data-testid={latest ? "zbot-discussion-latest" : "zbot-discussion-history"}
            aria-label={t("history")}
            className="my-4 min-w-0 space-y-3 text-ui-base text-foreground compact-web:px-4"
          >
            <div className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap rounded-xl bg-secondary px-3 py-2 [overflow-wrap:anywhere]">
              <div className="mb-1 flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
                <MessagesSquare className="size-3.5 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {t("ask")} ·{" "}
                  {d.replies
                    .map((r) => r.name)
                    .join(locale === "zh-CN" || locale === "ja-JP" ? "、" : ", ")}
                </span>
              </div>
              <Question value={d.question} />
            </div>
            <div className="space-y-2" aria-live={latest ? "polite" : "off"}>
              {d.replies.map((reply, index) => {
                const summary = reply.kind === "core" && d.replies.length > 1;
                return (
                  <div
                    key={discussionKey(reply)}
                    data-testid="zbot-discussion-answer"
                    className={
                      summary
                        ? "rounded-lg border border-border bg-surface px-3 py-2"
                        : "px-1 py-0.5"
                    }
                  >
                    <div className="flex min-w-0 items-center gap-2 text-ui-sm">
                      <RecipientIcon kind={reply.kind} />
                      <span className="truncate font-medium">{reply.name}</span>
                      {summary && (
                        <span className="shrink-0 text-foreground-subtle">{t("conclusion")}</span>
                      )}
                      {reply.answer && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="ml-auto h-7 shrink-0 text-ui-sm text-foreground-subtle compact-web:h-10"
                          data-testid="zbot-discussion-quote"
                          aria-label={t("quote") + " · " + reply.name}
                          onClick={() => state.quote(d, index)}
                        >
                          <Quote className="size-3" />
                          {t("quote")}
                        </Button>
                      )}
                    </div>
                    <div className="mt-1 select-text whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
                      {reply.answer || t(reply.status)}
                    </div>
                  </div>
                );
              })}
            </div>
            {retry && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="compact-web:h-10"
                onClick={state.refresh}
              >
                <RefreshCw />
                {t("refresh")}
              </Button>
            )}
          </section>
        );
      })}
    </>
  );
}

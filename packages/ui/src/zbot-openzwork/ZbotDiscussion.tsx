import { useContext, useRef, useState } from "react";
import { AtSign, Bot, Check, MessageSquare, Quote, RefreshCw, Sparkles, X } from "lucide-react";
import type { ZbotDiscussionTarget } from "./contract.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { DiscussionContext, discussionKey, useDiscussionTargets } from "./useZbotDiscussion.js";

export function RecipientIcon({ kind }: Pick<ZbotDiscussionTarget, "kind">) {
  if (kind === "core") return <Sparkles className="size-4 shrink-0 text-primary" />;
  return kind === "companion" ? (
    <Bot className="size-3.5 shrink-0" />
  ) : (
    <MessageSquare className="size-3.5 shrink-0" />
  );
}

export function ZbotInvite({
  disabled = false,
  focusEditor,
}: {
  disabled?: boolean;
  focusEditor?: () => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const state = useContext(DiscussionContext);
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id: "zbot.discuss." + id });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const result = useDiscussionTargets(open, query);
  const choices = useRef<HTMLDivElement>(null);
  const move = (step: number) => {
    const buttons = Array.from(
      choices.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? [],
    );
    const index = buttons.findIndex((b) => b === document.activeElement);
    const destination =
      index < 0 ? (step > 0 ? buttons[0] : buttons.at(-1)) : buttons[index + step];
    (destination ?? search.current)?.focus();
  };
  if (!state) return null;
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="icon-md"
          variant={state.targets.length ? "secondary" : "ghost"}
          className="compact-web:size-10"
          data-testid="zbot-discuss-open"
          aria-label={t("invite")}
          title={t("invite")}
          disabled={disabled}
        >
          <AtSign className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          search.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (restoreFocus.current) {
            event.preventDefault();
            restoreFocus.current = false;
            focusEditor?.();
          }
        }}
        side="top"
        align="start"
        collisionPadding={12}
        className="flex w-80 max-w-[calc(100vw-2rem)] max-h-[var(--radix-popover-content-available-height)] flex-col gap-2 overflow-y-auto p-2 text-ui-base"
      >
        <div className="flex items-center gap-2 px-1">
          <span className="flex-1 font-medium">{t("invite")}</span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="compact-web:min-h-10"
            data-testid="zbot-invite-done"
            onClick={() => {
              restoreFocus.current = true;
              setOpen(false);
            }}
          >
            {t("done")}
          </Button>
        </div>
        <Input
          ref={search}
          className="compact-web:h-10 compact-web:text-mobile-input-safe"
          data-testid="zbot-invite-search"
          value={query}
          placeholder={t("search")}
          aria-label={t("search")}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              move(e.key === "ArrowDown" ? 1 : -1);
            }
            if (e.key === "Enter") {
              e.preventDefault();
              const only = result?.rows.length === 1 ? result.rows[0] : undefined;
              if (
                !disabled &&
                only &&
                query.trim() &&
                !state.targets.some((t) => discussionKey(t) === discussionKey(only))
              ) {
                state.toggle(only);
                setQuery("");
              }
            }
          }}
        />
        <div
          ref={choices}
          className="min-h-16 max-h-[min(40dvh,18rem)] space-y-0.5 overflow-y-auto"
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              move(event.key === "ArrowDown" ? 1 : -1);
            }
          }}
        >
          {result?.rows.length ? (
            result.rows.map((target) => {
              const key = discussionKey(target);
              const checked = state.targets.some((t) => discussionKey(t) === key);
              const ref = target.session;
              const detail =
                ref && target.kind === "session"
                  ? [
                      ref.workspacePath.split(/[\\/]/).filter(Boolean).at(-1),
                      ref.sessionId.slice(-8),
                    ].join(" · ")
                  : t(target.kind);
              return (
                <Button
                  key={key}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={
                    "h-auto w-full justify-start gap-2 py-1.5 " +
                    (checked ? "bg-selected text-foreground" : "")
                  }
                  aria-pressed={checked}
                  data-testid={"zbot-invite-" + target.kind}
                  title={target.name + " · " + detail}
                  disabled={disabled || (!checked && state.targets.length >= 8)}
                  onClick={() => state.toggle(target)}
                >
                  <RecipientIcon kind={target.kind} />
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate">{target.name}</span>
                    <span className="block truncate text-ui-xs text-foreground-subtle">
                      {detail}
                    </span>
                  </span>
                  {checked ? <Check className="size-3.5" /> : null}
                </Button>
              );
            })
          ) : (
            <p role="status" className="px-2 py-3 text-ui-sm text-foreground-subtle">
              {t(!result ? "loading" : result.failed ? "error" : "noMatch")}
            </p>
          )}
        </div>
        <p className="px-1 text-ui-sm text-foreground-subtle">
          {t(state.targets.length >= 8 ? "limit" : "hint")}
        </p>
      </PopoverContent>
    </Popover>
  );
}

/** 只展示本次发送的意图。已送出的请求与答复在对应的时间线轮次里。 */
export function ZbotDiscussionStrip({
  disabled = false,
  onUnavailable,
}: {
  disabled?: boolean;
  onUnavailable?: () => void;
}) {
  const state = useContext(DiscussionContext);
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id: "zbot.discuss." + id });
  if (!state)
    return onUnavailable ? (
      <div
        role="alert"
        className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
      >
        <span className="min-w-0 flex-1">{t("blocked")}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={onUnavailable}
        >
          {t("discard")}
        </Button>
      </div>
    ) : null;
  const { targets, continuation, blocked, error } = state;
  if (!targets.length && !continuation && !blocked && !error) return null;
  const summary = targets.length > 1 && targets.some((t) => t.kind === "core");
  const cite = continuation
    ? intl.formatMessage({ id: "zbot.discuss.next" }, { name: continuation.senderName })
    : "";
  return (
    <div
      className="relative z-10 mb-2 min-w-0 space-y-1 rounded-xl border border-border bg-card px-2.5 py-2 text-ui-base text-foreground"
      data-testid="zbot-discussion-draft"
    >
      {targets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="zbot-discussion-targets">
          <span className="text-ui-sm font-medium text-foreground">{t("ask")}</span>
          {targets.map((target) => (
            <Button
              key={discussionKey(target)}
              type="button"
              variant="secondary"
              size="sm"
              className="min-w-0 max-w-full compact-web:h-9"
              aria-label={intl.formatMessage({ id: "zbot.discuss.remove" }, { name: target.name })}
              disabled={disabled}
              onClick={() => state.toggle(target)}
            >
              <RecipientIcon kind={target.kind} />
              <span className="truncate">@{target.name}</span>
              <X className="size-3" />
            </Button>
          ))}
          <span className="text-ui-sm text-foreground-subtle">
            {t(summary ? "summary" : "scope")}
          </span>
        </div>
      )}
      {continuation && (
        <div className="flex min-w-0 items-center gap-2" data-testid="zbot-discussion-next">
          <Quote className="size-3.5 shrink-0 text-foreground-subtle" />
          <div
            title={[state.question, continuation.text].filter(Boolean).join("\n")}
            className="min-w-0 flex-1"
          >
            <div className="truncate text-ui-sm font-medium">{cite}</div>
            <div className="truncate text-ui-sm text-foreground-subtle">{continuation.text}</div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            className="compact-web:size-9"
            aria-label={t("detach")}
            title={t("detach")}
            disabled={disabled}
            onClick={state.clearNext}
          >
            <X />
          </Button>
        </div>
      )}
      {(blocked || error) && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-ui-sm text-destructive">
          <span className="min-w-0 flex-1">{t(blocked ? "blocked" : error!)}</span>
          <Button
            type="button"
            size="icon-md"
            variant="ghost"
            aria-label={t("refresh")}
            onClick={state.refresh}
          >
            <RefreshCw />
          </Button>
          {blocked && (
            <Button type="button" size="sm" variant="outline" onClick={state.discard}>
              {t("discard")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

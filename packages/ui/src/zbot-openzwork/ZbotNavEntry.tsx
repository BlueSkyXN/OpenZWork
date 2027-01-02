import { Bot, ChevronDown, ChevronRight, Ellipsis, Sparkles } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ZbotEntryProps, ZbotTaskNavigation } from "./contract.js";
import { useZbotSurface } from "./useZbotWorkspace.js";

/** 主入口沿用一级导航的尺寸，激活态来自实际选中的任务，不能只靠 hover。 */
export function ZbotNavEntry({
  navigateToTask,
}: ZbotEntryProps & { navigateToTask: ZbotTaskNavigation }) {
  const { intl } = useZCodeIntl();
  const state = useZbotSurface();
  const nav = state?.nav;
  const [folded, setFolded] = useState(false);
  useLayoutEffect(() => {
    if (!nav) return;
    nav.current = navigateToTask;
    return () => {
      if (nav.current === navigateToTask) nav.current = null;
    };
  }, [nav, navigateToTask]);
  if (!state?.enabled || !state.overview) return null;
  const attention = state.overview.attention.length;
  const companions = state.overview.companions ?? [];
  const manage = intl.formatMessage({ id: "zbot.nav.manage" });
  return (
    <>
      <div className="flex min-w-0 items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="lg"
          className={
            "min-w-0 flex-1 justify-start gap-2 compact-web:h-10 " +
            (state.primary ? "bg-selected text-foreground" : "")
          }
          data-testid="zbot-sidebar-open"
          aria-current={state.primary ? "page" : undefined}
          onClick={state.openCore}
        >
          <Sparkles className="size-4" />
          <span className="min-w-0 flex-1 truncate text-left">
            {intl.formatMessage({ id: "zbot.nav.label" })}
          </span>
          {attention > 0 && (
            <span
              className="rounded-md bg-tag px-1.5 py-0.5 text-ui-xs font-medium tabular-nums text-foreground"
              aria-label={intl.formatMessage({ id: "zbot.nav.attention" }, { count: attention })}
            >
              {attention}
            </span>
          )}
        </Button>
        <Button
          variant="ghost"
          size="icon-md"
          className="compact-web:size-9"
          data-testid="zbot-sidebar-manage"
          aria-label={manage}
          title={manage}
          aria-expanded={state.visible}
          onClick={state.manage}
        >
          <Ellipsis />
        </Button>
        {companions.length > 0 && (
          <Button
            variant="ghost"
            size="icon-md"
            className="aria-expanded:bg-transparent hover:aria-expanded:bg-hover compact-web:size-9"
            aria-label={intl.formatMessage({ id: "zbot.tabs.companions" })}
            aria-expanded={!folded}
            onClick={() => setFolded((v) => !v)}
          >
            {folded ? <ChevronRight /> : <ChevronDown />}
          </Button>
        )}
      </div>
      {!folded && companions.length > 0 && (
        <div className="ml-5 max-h-[min(25dvh,12rem)] space-y-0.5 overflow-y-auto border-l border-border pl-1.5">
          {companions.map(({ name, session }) => {
            const active = !state.empty && state.active(session);
            return (
              <Button
                key={session.sessionId}
                variant="ghost"
                size="lg"
                data-testid="zbot-sidebar-companion"
                title={name}
                aria-current={active ? "page" : undefined}
                className={
                  "w-full min-w-0 justify-start gap-2 px-2 compact-web:h-10 " +
                  (active ? "bg-selected text-foreground" : "text-foreground-subtle")
                }
                onClick={() => void state.open(session)}
              >
                <Bot className="size-3.5 shrink-0" />
                <span className="truncate text-ui-base">{name}</span>
              </Button>
            );
          })}
        </div>
      )}
    </>
  );
}

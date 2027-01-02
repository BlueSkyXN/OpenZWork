import { useEffect, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  CircleDashed,
  Clock3,
  Inbox,
  RefreshCw,
  Settings2,
  X,
} from "lucide-react";
import { resolveWorkspaceKey, type ZCodeAutomation } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZbotInteraction } from "./ZbotInteraction.js";
import { ZbotCompanions } from "./ZbotCompanions.js";
import { ZbotDelegations } from "./ZbotDelegations.js";
import { ZbotDeliveryFiles } from "./ZbotDeliveryFiles.js";
import { ZbotPreferences } from "./ZbotPreferences.js";
import type { ZbotAttentionItem } from "./contract.js";
import type { ZbotWorkspaceState } from "./useZbotWorkspace.js";

function attentionLabel(item: ZbotAttentionItem) {
  if (item.attention?.kind === "approval") return "zbot.attention.approval";
  if (item.attention?.kind === "question") return "zbot.attention.question";
  return "zbot.attention.other";
}

function Plans({ state }: { state: ZbotWorkspaceState }) {
  const { intl, locale } = useZCodeIntl();
  const { agentService, overview } = state;
  const [plans, setPlans] = useState<ZCodeAutomation[] | null>(null);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let current = true;
    if (!agentService || !overview) return;
    const assistants = [
      overview.core?.session,
      ...(overview.companions ?? []).map((a) => a.session),
    ];
    void agentService.listAllAutomations().then(
      (items) => {
        if (!current) return;
        setPlans(
          items
            .filter(
              (item) =>
                item.enabled &&
                item.targetTaskId &&
                assistants.some(
                  (r) =>
                    r &&
                    r.sessionId === item.targetTaskId &&
                    resolveWorkspaceKey(r) === resolveWorkspaceKey(item),
                ),
            )
            .sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)),
        );
        fail(false);
      },
      () => {
        if (current) {
          setPlans(null);
          fail(true);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [agentService, overview]);
  if (!agentService) return null;
  return (
    <section className="min-w-0 space-y-2">
      <div className="flex items-center gap-2 text-ui-base font-medium">
        <Clock3 className="size-4" />
        {intl.formatMessage({ id: "automations.list.title" })}
        {state.openAutomations && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto text-ui-sm"
            onClick={() => {
              state.dismiss();
              state.openAutomations?.();
            }}
          >
            {intl.formatMessage({ id: "workspace.openScheduledSettings" })}
          </Button>
        )}
      </div>
      {plans?.length ? (
        plans.map((p) => (
          <div key={p.automationId} className="flex min-w-0 items-center gap-2 pl-6 text-ui-sm">
            <span className="flex-1 truncate" title={p.title}>
              {p.title}
            </span>
            {p.nextRunAt && (
              <time className="shrink-0 tabular-nums text-foreground-subtle">
                {new Date(p.nextRunAt).toLocaleString(locale, {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            )}
          </div>
        ))
      ) : (
        <p className="pl-6 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id: failed ? "zbot.error.unavailable" : plans ? "zbot.work.noPlans" : "common.loading",
          })}
        </p>
      )}
    </section>
  );
}

export function ZbotDialog({ state }: { state: ZbotWorkspaceState }) {
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id: "zbot." + id });
  const [settings, showSettings] = useState(false);
  const [handling, setHandling] = useState<string | null>(null);
  const {
    service,
    overview,
    companionService,
    modelSelectionService,
    grantService,
    open,
    refresh: onRefresh,
    isWebRemoteControl,
  } = state;
  if (!service || !overview) return null;
  const running = overview.delegations.filter(
    (d) => !d.settledAt && ["pending", "running"].includes(d.status),
  );
  const results = overview.delegations.filter(
    (d) => !["pending", "running", "needs_attention"].includes(d.status),
  );
  const close = () => state.request(false);
  const action = "shrink-0 compact-web:size-10";
  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground compact-web:[&_button:not([role=checkbox]):not([role=switch])]:min-h-10 compact-web:[&_input:not([type=checkbox])]:min-h-10"
      data-testid="zbot-dialog"
      // 主会话的默认右栏缩窄时可以收起；用户开始处置或编辑后，继续在抽屉显示。
      onClickCapture={(event) => {
        if (
          state.docked &&
          event.target instanceof Element &&
          event.target.closest("button, summary")
        )
          state.request(true);
      }}
      onChangeCapture={() => {
        if (state.docked) state.request(true);
      }}
    >
      <div className="flex min-h-12 shrink-0 items-center gap-1 border-b border-border px-3">
        {settings && (
          <Button
            size="icon-lg"
            className={action}
            variant="ghost"
            data-testid="zbot-preferences-back"
            title={t("work.title")}
            aria-label={t("work.title")}
            onClick={() => showSettings(false)}
          >
            <ArrowLeft />
          </Button>
        )}
        <h2 className="min-w-0 flex-1 truncate pl-1 text-ui-base font-medium">
          {t(settings ? "work.settings" : "work.title")}
        </h2>
        {!settings && (
          <>
            <Button
              variant="ghost"
              size="icon-lg"
              className={action}
              data-testid="zbot-workbench-refresh"
              title={t("work.refresh")}
              aria-label={t("work.refresh")}
              onClick={() => void onRefresh()}
            >
              <RefreshCw />
            </Button>
            <Button
              variant="ghost"
              size="icon-lg"
              className={action}
              data-testid="zbot-preferences"
              title={t("work.settings")}
              aria-label={t("work.settings")}
              onClick={() => {
                state.revision.setState(null, true);
                showSettings(true);
              }}
            >
              <Settings2 />
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          size="icon-lg"
          className={action}
          data-testid="zbot-workbench-close"
          aria-label={t("work.close")}
          title={t("work.close")}
          onClick={close}
        >
          <X />
        </Button>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-3 [overflow-wrap:anywhere]">
        {settings ? (
          <ZbotPreferences
            service={service}
            modelSelectionService={modelSelectionService}
            grantService={grantService}
            close={close}
          />
        ) : (
          <>
            <Tabs
              defaultValue="overview"
              className="min-w-0 gap-4"
              onValueChange={() => state.revision.setState(null, true)}
            >
              <TabsList
                className={
                  "grid h-auto w-full gap-1 rounded-lg border border-border bg-surface p-1 group-data-horizontal/tabs:h-auto " +
                  (companionService ? "grid-cols-2" : "grid-cols-1")
                }
              >
                <TabsTrigger
                  value="overview"
                  data-testid="zbot-tab-attention"
                  className="h-auto min-h-8 whitespace-normal px-2 py-1 text-ui-sm text-foreground-subtle hover:text-foreground data-[state=active]:border-border data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-none dark:data-[state=active]:border-border dark:data-[state=active]:bg-card compact-web:min-h-10"
                >
                  {t("work.overview")}
                </TabsTrigger>
                {companionService && (
                  <TabsTrigger
                    value="companions"
                    data-testid="zbot-tab-companions"
                    className="h-auto min-h-8 whitespace-normal px-2 py-1 text-ui-sm text-foreground-subtle hover:text-foreground data-[state=active]:border-border data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-none dark:data-[state=active]:border-border dark:data-[state=active]:bg-card compact-web:min-h-10"
                  >
                    {t("tabs.companions")}
                  </TabsTrigger>
                )}
              </TabsList>
              <TabsContent value="overview" className="min-w-0 space-y-5 px-1">
                {!state.primary && overview.core?.session && (
                  <Button
                    className="w-full"
                    variant="outline"
                    size="lg"
                    data-testid="zbot-open-chat"
                    onClick={() => void open(overview.core!.session!)}
                  >
                    {t("dialog.openChat")}
                  </Button>
                )}
                {!overview.attention.length && !running.length ? (
                  <div
                    className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle"
                    data-testid="zbot-activity-summary"
                  >
                    <span className="inline-flex items-center gap-1.5 tabular-nums">
                      <Inbox className="size-3.5" />
                      {t("tabs.attention")} 0
                    </span>
                    <span className="inline-flex items-center gap-1.5 tabular-nums">
                      <CircleDashed className="size-3.5" />
                      {t("status.running")} 0
                    </span>
                  </div>
                ) : (
                  <>
                    <section className="space-y-2">
                      <h3 className="flex items-center gap-2 text-ui-base font-medium">
                        <Inbox className="size-4" />
                        {t("tabs.attention")}
                        {overview.attention.length > 0 && (
                          <span className="rounded-md bg-tag px-1.5 py-0.5 text-ui-xs font-medium tabular-nums text-foreground-subtle">
                            {overview.attention.length}
                          </span>
                        )}
                      </h3>
                      {overview.attention.length ? (
                        <ul className="flex flex-col gap-1.5" data-testid="zbot-attention-list">
                          {overview.attention.map((item) => {
                            const key = JSON.stringify([
                              item.session.sourceServerId,
                              item.session.sessionId,
                            ]);
                            return (
                              <li
                                key={key}
                                className="flex flex-col gap-1.5 rounded-xl border border-border bg-card p-2.5"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <div className="min-w-0 basis-full">
                                    <div className="truncate text-ui-base font-medium text-foreground">
                                      {item.title}
                                    </div>
                                    {/* 修复原因：改用语义次要文本令牌 text-foreground-subtle 替换未定义令牌。 */}
                                    <div className="truncate text-ui-sm text-foreground-subtle">
                                      {item.attention?.message ??
                                        intl.formatMessage({ id: attentionLabel(item) })}
                                    </div>
                                  </div>
                                  <Button
                                    variant={handling === key ? "secondary" : "outline"}
                                    size="sm"
                                    data-testid="zbot-attention-handle"
                                    aria-expanded={handling === key}
                                    onClick={() =>
                                      setHandling((current) => (current === key ? null : key))
                                    }
                                  >
                                    {intl.formatMessage({ id: "zbot.interaction.handle" })}
                                  </Button>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => open(item.session)}
                                  >
                                    {intl.formatMessage({ id: "zbot.session.open" })}
                                  </Button>
                                </div>
                                {handling === key ? (
                                  <ZbotInteraction
                                    session={item.session}
                                    {...(isWebRemoteControl ? { isWebRemoteControl: true } : {})}
                                    onSettled={onRefresh}
                                  />
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        <p className="pl-6 text-ui-sm text-foreground-subtle">
                          {intl.formatMessage({ id: "zbot.attention.empty" })}
                        </p>
                      )}
                    </section>
                    <section className="space-y-2 border-t border-border pt-4">
                      <h3 className="flex items-center gap-2 text-ui-base font-medium">
                        <CircleDashed className="size-4" />
                        {t("status.running")}
                      </h3>
                      {running.length ? (
                        <ZbotDelegations
                          service={service}
                          delegations={running}
                          onOpenSession={open}
                          onChanged={onRefresh}
                        />
                      ) : (
                        <p className="pl-6 text-ui-sm text-foreground-subtle">
                          {t("work.noRunning")}
                        </p>
                      )}
                    </section>
                  </>
                )}
                <ZbotDeliveryFiles state={state} />
                <Plans state={state} />
                <section className="space-y-2 border-t border-border pt-4">
                  <h3 className="flex items-center gap-2 text-ui-base font-medium">
                    <CheckCircle2 className="size-4" />
                    {t("work.results")}
                  </h3>
                  {results.length ? (
                    <ZbotDelegations
                      service={service}
                      delegations={results}
                      editor={state.revision}
                      core={overview.core?.session}
                      history={overview.delegations}
                      onOpenSession={open}
                      onChanged={onRefresh}
                    />
                  ) : (
                    <p className="pl-6 text-ui-sm text-foreground-subtle">{t("work.noResults")}</p>
                  )}
                </section>
              </TabsContent>
              {companionService && (
                <TabsContent className="min-w-0" value="companions">
                  <ZbotCompanions
                    companions={companionService}
                    service={service}
                    modelSelectionService={modelSelectionService}
                    open={open}
                    close={close}
                  />
                </TabsContent>
              )}
            </Tabs>
          </>
        )}
      </div>
    </div>
  );
}

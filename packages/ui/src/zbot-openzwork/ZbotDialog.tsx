import { useState } from "react";
import type {
  IModelSelectionService,
  IZbotService,
  IZbotGrantService,
  IZbotCompanionService,
  ZbotAttentionItem,
  ZbotOverview,
  ZbotSessionRef,
  ZbotTaskNavigation,
} from "@/zbot-openzwork/contract.js";
import { createUuid } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { ZbotDelegations } from "@/zbot-openzwork/ZbotDelegations.js";
import { ZbotAutomaticForm } from "@/zbot-openzwork/ZbotAutomaticForm.js";
import { ZbotGrantForm } from "@/zbot-openzwork/ZbotGrantForm.js";
import { ZbotCompanions } from "@/zbot-openzwork/ZbotCompanions.js";
import { ZbotModelForm } from "@/zbot-openzwork/ZbotModelForm.js";
import { ZbotSoulForm } from "@/zbot-openzwork/ZbotSoulForm.js";
import { ZbotInteraction } from "@/zbot-openzwork/ZbotInteraction.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";

export interface ZbotDialogProps {
  navigateToTask: ZbotTaskNavigation;
  service: IZbotService;
  modelSelectionService?: IModelSelectionService;
  grantService?: IZbotGrantService;
  companionService?: IZbotCompanionService;
  overview: ZbotOverview;
  onOpenChange(open: boolean): void;
  onRefresh(): Promise<void>;
  isWebRemoteControl?: boolean;
}

function attentionLabel(item: ZbotAttentionItem) {
  if (item.attention?.kind === "approval") return "zbot.attention.approval";
  if (item.attention?.kind === "question") return "zbot.attention.question";
  return "zbot.attention.other";
}

/** 还没有核心会话时，用本人的第一条消息创建它；之后在标准会话界面继续对话。 */
function ZbotStart(props: { service: IZbotService; onStarted(session: ZbotSessionRef): void }) {
  const { intl } = useZCodeIntl();
  const [text, setText] = useState("");
  const [requestId, setRequestId] = useState(() => createUuid());
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      const result = await props.service.startCore({ prompt: text, requestId });
      if (result.session) {
        setText("");
        setRequestId(createUuid());
        props.onStarted(result.session);
      } else {
        toast(intl.formatMessage({ id: "zbot.start.failed" }), { variant: "warning" });
      }
    } catch (error) {
      logger.warn("[zbot] start failed", error);
      toast(intl.formatMessage({ id: "zbot.start.failed" }), { variant: "warning" });
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        value={text}
        rows={3}
        placeholder={intl.formatMessage({ id: "zbot.start.placeholder" })}
        data-testid="zbot-start-input"
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex justify-end">
        <Button
          disabled={!text.trim() || sending}
          data-testid="zbot-start-send"
          onClick={() => void send()}
        >
          {intl.formatMessage({ id: "zbot.start.send" })}
        </Button>
      </div>
    </div>
  );
}

export function ZbotDialog({
  navigateToTask,
  service,
  modelSelectionService,
  grantService,
  companionService,
  overview,
  onOpenChange,
  onRefresh,
  isWebRemoteControl,
}: ZbotDialogProps) {
  const { intl } = useZCodeIntl();
  const tabs = useTabStoreApi();
  // 同一时间只就地展开一项待处理，避免同时挂多条会话数据面。
  const [handling, setHandling] = useState<string | null>(null);
  // 修复原因：打开面板时手上的总览可能是旧的，随后才重读；只用 defaultValue 会停在旧数据选的
  // 分页，有待处理也显示「委托」。本人点过分页前，分页跟随当前总览。
  const [chosenTab, setChosenTab] = useState<string | null>(null);
  const tab = chosenTab ?? (overview.attention.length ? "attention" : "delegations");
  const open = async (session: ZbotSessionRef) => {
    // 直接写 activeTaskId 会绕开工作台分屏和手机工作区切换。由侧栏按实际导航回执决定是否关闭。
    const result = await navigateToTask(
      session.workspacePath,
      session.sessionId,
      session.workspaceIdentity,
    );
    if (result.status === "opened") onOpenChange(false);
  };
  const core = overview.core;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[calc(100vh-6rem)] max-w-2xl flex-col gap-4 overflow-hidden rounded-2xl"
        data-testid="zbot-dialog"
      >
        <DialogHeader>
          <DialogTitle className="text-ui-lg font-medium text-foreground">
            {intl.formatMessage({ id: "zbot.dialog.title" })}
          </DialogTitle>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {intl.formatMessage({ id: "zbot.dialog.description" })}
          </DialogDescription>
        </DialogHeader>
        {core?.session ? (
          <div className="flex justify-end">
            <Button data-testid="zbot-open-chat" onClick={() => open(core.session!)}>
              {intl.formatMessage({ id: "zbot.dialog.openChat" })}
            </Button>
          </div>
        ) : (
          <ZbotStart service={service} onStarted={open} />
        )}
        <Tabs value={tab} onValueChange={setChosenTab} className="min-h-0 flex-1">
          <TabsList className="h-auto max-w-full flex-wrap">
            {companionService && (
              <TabsTrigger value="companions" data-testid="zbot-tab-companions">
                {intl.formatMessage({ id: "zbot.tabs.companions" })}
              </TabsTrigger>
            )}
            <TabsTrigger value="attention" data-testid="zbot-tab-attention">
              {intl.formatMessage({ id: "zbot.tabs.attention" })}
            </TabsTrigger>
            <TabsTrigger value="delegations">
              {intl.formatMessage({ id: "zbot.tabs.delegations" })}
            </TabsTrigger>
            <TabsTrigger value="profile" data-testid="zbot-tab-soul">
              {intl.formatMessage({ id: "zbot.tabs.soul" })}
            </TabsTrigger>
            <TabsTrigger value="models" data-testid="zbot-tab-models">
              {intl.formatMessage({ id: "zbot.tabs.models" })}
            </TabsTrigger>
            <TabsTrigger value="automatic" data-testid="zbot-tab-automatic">
              {intl.formatMessage({ id: "zbot.tabs.automatic" })}
            </TabsTrigger>
            {grantService && (
              <TabsTrigger value="grants" data-testid="zbot-tab-grants">
                {intl.formatMessage({ id: "zbot.tabs.grants" })}
              </TabsTrigger>
            )}
          </TabsList>
          <TabsContent value="attention" className="min-h-0 overflow-y-auto">
            {overview.attention.length ? (
              <ul className="flex flex-col gap-1" data-testid="zbot-attention-list">
                {overview.attention.map((item) => {
                  const key = JSON.stringify([item.session.sourceServerId, item.session.sessionId]);
                  return (
                    <li key={key} className="flex flex-col gap-1 rounded-lg px-2 py-1.5">
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-ui-base text-foreground">{item.title}</div>
                          <div className="truncate text-ui-sm text-muted-foreground">
                            {item.attention?.message ??
                              intl.formatMessage({ id: attentionLabel(item) })}
                          </div>
                        </div>
                        <Button
                          variant={handling === key ? "secondary" : "outline"}
                          size="sm"
                          data-testid="zbot-attention-handle"
                          aria-expanded={handling === key}
                          onClick={() => setHandling((current) => (current === key ? null : key))}
                        >
                          {intl.formatMessage({ id: "zbot.interaction.handle" })}
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => open(item.session)}>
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
              <p className="px-2 py-4 text-ui-sm text-muted-foreground">
                {intl.formatMessage({ id: "zbot.attention.empty" })}
              </p>
            )}
          </TabsContent>
          {companionService && (
            <TabsContent value="companions" className="min-h-0 overflow-y-auto">
              <ZbotCompanions
                companions={companionService}
                service={service}
                modelSelectionService={modelSelectionService}
                open={open}
                close={() => onOpenChange(false)}
              />
            </TabsContent>
          )}
          <TabsContent value="delegations" className="min-h-0 overflow-y-auto">
            <ZbotDelegations
              service={service}
              delegations={overview.delegations}
              onOpenSession={open}
              onChanged={onRefresh}
            />
          </TabsContent>
          <TabsContent value="profile" className="min-h-0 overflow-y-auto">
            <ZbotSoulForm service={service} />
            <div className="flex justify-end px-2 pb-2">
              <Button
                variant="outline"
                data-testid="zbot-open-memory"
                onClick={() => {
                  onOpenChange(false);
                  setPendingSettingsSection("memory");
                  tabs.getState().openSettingsTab();
                }}
              >
                {intl.formatMessage({ id: "zbot.companion.memory" })}
              </Button>
            </div>
          </TabsContent>
          <TabsContent value="models" className="min-h-0 overflow-y-auto">
            <ZbotModelForm service={service} modelSelectionService={modelSelectionService} />
          </TabsContent>
          <TabsContent value="automatic" className="min-h-0 overflow-y-auto">
            <ZbotAutomaticForm service={service} />
          </TabsContent>
          {grantService && (
            <TabsContent value="grants" className="min-h-0 overflow-y-auto">
              <ZbotGrantForm service={grantService} />
            </TabsContent>
          )}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

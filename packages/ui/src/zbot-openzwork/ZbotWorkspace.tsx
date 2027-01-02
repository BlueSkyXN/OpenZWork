import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";
import { createPortal } from "react-dom";
import { ArrowUp, PanelRight, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZbotDialog } from "./ZbotDialog.js";
import { Workspace, useZbotSurface, type ZbotWorkspaceState } from "./useZbotWorkspace.js";

function Welcome({ state }: { state: ZbotWorkspaceState }) {
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id: "zbot." + id });
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(state.initialDraft);
  const [manualCopy, setManualCopy] = useState(false);
  useLayoutEffect(() => {
    if (!state.visible) ref.current?.focus();
  }, [state.visible]);
  return (
    <div
      data-testid="zbot-welcome"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-background text-foreground"
    >
      <div className="flex items-center justify-end gap-1 p-3">
        {!state.visible && (
          <Button variant="ghost" size="lg" className="compact-web:h-10" onClick={state.manage}>
            <PanelRight />
            {t("work.title")}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-lg"
          className="compact-web:size-10"
          data-testid="zbot-welcome-close"
          aria-label={t("work.close")}
          onClick={state.dismiss}
        >
          <X />
        </Button>
      </div>
      <div className="mx-auto my-auto flex w-full max-w-2xl flex-col gap-5 px-5 pb-16">
        <div className="flex flex-col items-center gap-2 text-center">
          <Sparkles className="size-6 text-foreground" />
          <h1 className="text-ui-xl font-semibold">Zbot</h1>
          <p className="max-w-md text-ui-base text-foreground-subtle">{t("work.welcome")}</p>
        </div>
        <form
          className="rounded-2xl border border-border bg-card px-3 py-3 focus-within:border-border-hover"
          onSubmit={(e) => {
            e.preventDefault();
            void state.start();
          }}
        >
          <Textarea
            ref={ref}
            className="min-h-20 max-h-60 resize-none border-0 bg-transparent p-1 text-ui-base text-foreground shadow-none placeholder:text-foreground-subtlest focus-visible:ring-0 compact-web:text-mobile-input-safe"
            data-testid="zbot-start-input"
            placeholder={t("start.placeholder")}
            aria-label={t("start.placeholder")}
            value={text}
            onChange={(e) => {
              state.changeDraft(e.target.value);
              setText(e.target.value);
            }}
            disabled={state.sending}
            onKeyDown={(e) => {
              if (
                !state.hasDestination &&
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                !state.mobile
              ) {
                e.preventDefault();
                void state.start();
              }
            }}
          />
          {state.hasDestination ? (
            <div className="flex flex-wrap items-center justify-end gap-2 pl-1">
              <span role="status" className="min-w-40 flex-1 text-ui-sm text-foreground-subtle">
                {t(manualCopy ? "start.manualCopy" : "start.existing")}
              </span>
              <Button
                type="button"
                className="compact-web:min-h-10"
                data-testid="zbot-start-copy"
                onClick={async () => {
                  if ((await state.resume(!manualCopy && Boolean(text.trim()))) === false) {
                    setManualCopy(true);
                    ref.current?.select();
                  }
                }}
              >
                {t(manualCopy || !text.trim() ? "session.open" : "start.copyOpen")}
              </Button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 pl-1">
              <span className="text-ui-sm text-foreground-subtle">{t("work.firstHint")}</span>
              <Button
                size="icon-lg"
                type="submit"
                className="shrink-0 rounded-full compact-web:size-10"
                data-testid="zbot-start-send"
                disabled={state.sending || !text.trim()}
                aria-label={t("start.send")}
              >
                <ArrowUp />
              </Button>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}

/** 手机首页不挂载工具面板。只借用当前首页的进入会话动作，不改变选中的工作区或任务。 */
export function ZbotMobileHome({ navigateToChat }: { navigateToChat: () => void }) {
  const enter = useZbotSurface()?.enterMobileChat;
  useLayoutEffect(() => {
    if (!enter) return;
    enter.current = navigateToChat;
    return () => {
      if (enter.current === navigateToChat) enter.current = null;
    };
  }, [enter, navigateToChat]);
  return null;
}

// ZB-39：关闭文件预览或调整宽度时，右栏与抽屉会互换。两处只提供挂载位置，
// 工作台使用同一个容器，防止 React 重建表单、丢失草稿或重发正在处理的请求。
const WorkbenchSlot = createContext<RefCallback<HTMLElement> | null>(null);

export function ZbotWorkspaceBoundary({
  value,
  children,
}: {
  value: ZbotWorkspaceState;
  children: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  const [mount] = useState(() => {
    if (typeof document === "undefined") return null;
    const node = document.createElement("div");
    node.className = "flex h-full min-h-0 min-w-0 flex-1 flex-col";
    return node;
  });
  const attach = useCallback(
    (slot: HTMLElement | null) => {
      if (!slot || !mount) return;
      slot.appendChild(mount);
      return () => {
        if (mount.parentElement === slot) mount.remove();
      };
    },
    [mount],
  );
  return (
    <Workspace.Provider value={value}>
      <WorkbenchSlot.Provider value={attach}>{children}</WorkbenchSlot.Provider>
      {value.visible && mount && createPortal(<ZbotDialog state={value} />, mount)}
      {value.mobile && value.empty && !value.visible && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) value.dismiss();
          }}
        >
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            className="flex h-dvh max-w-full flex-col gap-0 rounded-none border-0 p-0"
          >
            <DialogTitle className="sr-only">Zbot</DialogTitle>
            <Welcome state={value} />
          </DialogContent>
        </Dialog>
      )}
      {value.visible && !value.docked && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) value.request(false);
          }}
        >
          {/* 修复原因：Windows Electron titleBarOverlay 位于视口右上角，抽屉顶部需让出安全高度并禁用拖拽区以免遮挡关闭按钮。 */}
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            onInteractOutside={(event) => {
              // 工作台位于抽屉内部，但由上面的稳定 Portal 渲染。仅豁免其内部交互。
              if (event.target instanceof Node && mount?.contains(event.target))
                event.preventDefault();
            }}
            className="inset-y-0 right-0 left-auto flex h-dvh w-full max-w-md translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-y-0 border-r-0 p-0 [app-region:no-drag] platform-win-desktop:pt-9"
          >
            <DialogTitle className="sr-only">
              {intl.formatMessage({ id: "zbot.work.title" })}
            </DialogTitle>
            <div ref={attach} className="flex min-h-0 min-w-0 flex-1" />
          </DialogContent>
        </Dialog>
      )}
    </Workspace.Provider>
  );
}

/** 与普通会话共用内容区。依据实际可用宽度收起工作台，避免同时打开工具面板时挤压对话。 */
export function ZbotStage({ children }: { children: ReactNode }) {
  const state = useZbotSurface();
  const attach = useContext(WorkbenchSlot);
  const box = useRef<HTMLDivElement>(null);
  const setWide = state?.setWide;
  const { intl } = useZCodeIntl();
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !setWide || typeof ResizeObserver === "undefined") return;
    const observe = new ResizeObserver(([entry]) => {
      if (entry) setWide(entry.contentRect.width >= 810);
    });
    observe.observe(node);
    return () => {
      observe.disconnect();
      // 工作树创建页不挂载分栏，卸载时让面板回到抽屉。
      setWide(false);
    };
  }, [setWide]);
  return (
    <div ref={box} className="flex h-full min-h-0 min-w-0 flex-1">
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {state?.empty && !state.mobile ? (
          <Welcome state={state} />
        ) : (
          <>
            {state?.name && !state.visible && (
              <div className="flex shrink-0 justify-end px-3 pt-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-ui-sm text-foreground-subtle compact-web:h-10"
                  data-testid="zbot-workbench-show"
                  onClick={state.manage}
                >
                  <PanelRight />
                  {intl.formatMessage({ id: "zbot.work.title" })}
                </Button>
              </div>
            )}
            {children}
          </>
        )}
      </div>
      {state?.docked && state.visible && (
        <aside
          className="flex w-80 shrink-0 flex-col border-l border-border bg-background"
          data-testid="zbot-workbench"
          ref={attach}
        />
      )}
    </div>
  );
}

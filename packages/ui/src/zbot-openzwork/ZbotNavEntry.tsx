import { Sparkles } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZbotDialog } from "@/zbot-openzwork/ZbotDialog.js";
import type { ZbotEntryProps, ZbotTaskNavigation } from "@/zbot-openzwork/contract.js";
import { useZbot } from "@/zbot-openzwork/useZbot.js";

/** 侧栏的 Zbot 入口：只在 Zbot 已启用时出现，桌面与网页远控相同。 */
export function ZbotNavEntry(props: ZbotEntryProps & { navigateToTask: ZbotTaskNavigation }) {
  const { intl } = useZCodeIntl();
  const zbot = useZbot(props);
  const [open, setOpen] = useState(false);
  if (!zbot.service || !zbot.overview?.enabled) return null;
  const attention = zbot.overview.attention.length;
  return (
    <>
      <Button
        variant="ghost"
        size="lg"
        className={`w-full justify-start gap-2 ${open ? "bg-selected text-foreground" : ""}`}
        aria-pressed={open}
        data-testid="zbot-sidebar-open"
        onClick={() => {
          setOpen(true);
          // 其他本机会话的待处理变化不经过 Zbot 服务的变化事件；打开面板时重读一次。
          void zbot.refresh();
        }}
      >
        <Sparkles className="size-4" />
        <span className="min-w-0 flex-1 truncate text-left">
          {intl.formatMessage({ id: "zbot.nav.label" })}
        </span>
        {attention > 0 ? (
          <span
            className="rounded-sm bg-secondary px-1.5 text-ui-xs text-foreground"
            aria-label={intl.formatMessage({ id: "zbot.nav.attention" }, { count: attention })}
          >
            {attention}
          </span>
        ) : null}
      </Button>
      {open ? (
        <ZbotDialog
          service={zbot.service}
          navigateToTask={props.navigateToTask}
          modelSelectionService={zbot.modelSelectionService}
          grantService={zbot.grantService}
          companionService={zbot.companionService}
          overview={zbot.overview}
          onOpenChange={setOpen}
          onRefresh={zbot.refresh}
          {...(props.isWebRemoteControl ? { isWebRemoteControl: true } : {})}
        />
      ) : null}
    </>
  );
}

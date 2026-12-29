import { useState } from "react";
import type { IZbotService, ZbotDelegation, ZbotSessionRef } from "@/zbot-openzwork/contract.js";
import { createUuid } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

function Revision(props: { service: IZbotService; delegation: ZbotDelegation; onDone(): void }) {
  const { intl } = useZCodeIntl();
  const [text, setText] = useState("");
  const [requestId, setRequestId] = useState(() => createUuid());
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      const result = await props.service.requestRevision({
        delegationId: props.delegation.id,
        text,
        requestId,
      });
      if (result.admission === "rejected") {
        // CLI 会记住已拒绝的请求。本人再次提交才使用新编号，已撤回的命令不能换号重投。
        if (result.reason !== "fault.command.inputCancelled") setRequestId(createUuid());
        toast(
          intl.formatMessage(
            { id: "zbot.delegation.revisionRejected" },
            { reason: result.reason ?? "" },
          ),
          { variant: "warning" },
        );
        return;
      }
      // 回执丢失时 Host 已按原命令跟踪，提示等待核对并刷新，避免误报成功或重复提交。
      if (result.admission === "unknown")
        toast(intl.formatMessage({ id: "zbot.delegation.revisionUnknown" }), { variant: "info" });
      else
        toast(intl.formatMessage({ id: "zbot.delegation.revisionSent" }), { variant: "success" });
      props.onDone();
    } catch (error) {
      logger.warn("[zbot] revision failed", error);
      toast(intl.formatMessage({ id: "zbot.error.unavailable" }), { variant: "warning" });
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="flex flex-col gap-2 pt-2">
      <SettingsFormTextarea
        value={text}
        rows={2}
        placeholder={intl.formatMessage({ id: "zbot.delegation.revisionPlaceholder" })}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex justify-end">
        <Button size="sm" disabled={!text.trim() || sending} onClick={() => void send()}>
          {intl.formatMessage({ id: "zbot.delegation.revision" })}
        </Button>
      </div>
    </div>
  );
}

export function ZbotDelegations(props: {
  service: IZbotService;
  delegations: readonly ZbotDelegation[];
  onOpenSession(session: ZbotSessionRef): void;
  onChanged(): Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const [expanded, setExpanded] = useState<string | null>(null);
  if (!props.delegations.length)
    return (
      <p className="px-2 py-4 text-ui-sm text-muted-foreground">
        {intl.formatMessage({ id: "zbot.delegations.empty" })}
      </p>
    );
  return (
    <ul className="flex flex-col gap-1" data-testid="zbot-delegation-list">
      {props.delegations.map((delegation) => {
        const isOpen = expanded === delegation.id;
        return (
          <li key={delegation.id} className="rounded-lg px-2 py-1.5" data-testid="zbot-delegation">
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                aria-expanded={isOpen}
                onClick={() => setExpanded(isOpen ? null : delegation.id)}
              >
                <div className="truncate text-ui-base text-foreground">
                  {delegation.revisionOf
                    ? `${intl.formatMessage({ id: "zbot.delegation.revisionOf" })} · `
                    : ""}
                  {delegation.title}
                </div>
                <div className="truncate text-ui-sm text-muted-foreground">
                  {intl.formatMessage({ id: `zbot.status.${delegation.status}` })}
                  {delegation.attention?.message ? ` · ${delegation.attention.message}` : ""}
                </div>
              </button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => props.onOpenSession(delegation.target)}
              >
                {intl.formatMessage({ id: "zbot.session.open" })}
              </Button>
            </div>
            {!isOpen && delegation.preview && (
              <button
                type="button"
                className="mt-1 line-clamp-2 w-full text-left text-ui-sm text-foreground-subtle [overflow-wrap:anywhere] hover:text-foreground"
                onClick={() => setExpanded(delegation.id)}
              >
                {delegation.preview}
              </button>
            )}
            {isOpen ? (
              <div className="pt-2">
                {delegation.preview ? (
                  <p className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded-md bg-surface px-3 py-2 text-ui-sm text-foreground">
                    {delegation.preview}
                  </p>
                ) : null}
                {delegation.status === "completed" ? (
                  <Revision
                    service={props.service}
                    delegation={delegation}
                    onDone={() => {
                      setExpanded(null);
                      void props.onChanged();
                    }}
                  />
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

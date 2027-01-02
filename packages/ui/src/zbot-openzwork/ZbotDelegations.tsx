import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useStore } from "zustand";
import { createRevisionDraft, revisionKey, type RevisionEditor } from "./revisionDraft.js";
import type { IZbotService, ZbotDelegation, ZbotSessionRef } from "@/zbot-openzwork/contract.js";
import { createUuid } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

function Revision(props: {
  editor: RevisionEditor;
  service: IZbotService;
  delegation: ZbotDelegation;
  history: readonly ZbotDelegation[];
  onRefresh(): Promise<void>;
  onDone(): void;
}) {
  const { intl } = useZCodeIntl();
  const { editor } = props;
  const draft = useStore(editor);
  if (!draft) return null;
  const { text, previous, sending, form } = draft;
  // 同一交付也可能已被本人关闭后重开。迟到回执只能处理发起请求的那份表单。
  const current = () => editor.getState()?.form === form;
  const checking =
    previous &&
    !previous.accepted &&
    !props.history.some(
      (item) =>
        item.id === previous.id &&
        item.revisionOf === props.delegation.id &&
        item.status !== "pending",
    );
  const send = async () => {
    if (!current() || editor.getState()?.sending || (!checking && !text.trim())) return;
    editor.setState({ sending: true });
    try {
      if (checking) {
        await props.onRefresh();
        return;
      }
      // 未取得回执时沿用原编号。只有本人确认单独提交新稿，才开始另一笔返工。
      const last = previous ? null : draft.attempt;
      const requestId = last?.id ?? createUuid();
      const edited = !!last && (last.edited || last.text !== text);
      editor.setState({ attempt: { id: requestId, text, edited }, previous: null });
      const result = await props.service.requestRevision({
        delegationId: props.delegation.id,
        text,
        requestId,
      });
      if (!current()) return;
      if (result.admission === "rejected") {
        // CLI 会记住已拒绝的请求。本人再次提交才使用新编号，已撤回的命令不能换号重投。
        if (result.reason !== "fault.command.inputCancelled") editor.setState({ attempt: null });
        toast(
          intl.formatMessage(
            { id: "zbot.delegation.revisionRejected" },
            { reason: result.reason ?? "" },
          ),
          { variant: "warning" },
        );
        return;
      }
      // 旧命令的回执不能清空后来编辑的草稿。冲突后只跟踪原委托，避免一再用同号发送新正文。
      if (
        result.reason === "proto.commandConflict" ||
        (edited && result.reason === "duplicate") ||
        editor.getState()?.text !== text
      ) {
        editor.setState({
          previous: { id: result.delegationId, accepted: result.admission === "accepted" },
        });
        void props.onRefresh();
        return;
      }
      // 回执丢失时 Host 已按原命令跟踪，提示等待核对并刷新，避免误报成功或重复提交。
      if (result.admission === "unknown")
        toast(intl.formatMessage({ id: "zbot.delegation.revisionUnknown" }), { variant: "info" });
      else
        toast(intl.formatMessage({ id: "zbot.delegation.revisionSent" }), { variant: "success" });
      props.onDone();
    } catch (error) {
      if (!current()) return;
      logger.warn("[zbot] revision failed", error);
      toast(intl.formatMessage({ id: "zbot.error.unavailable" }), { variant: "warning" });
    } finally {
      if (current()) editor.setState({ sending: false });
    }
  };
  return (
    <div className="flex flex-col gap-2 pt-2">
      <SettingsFormTextarea
        value={text}
        rows={2}
        className="compact-web:text-mobile-input-safe"
        placeholder={intl.formatMessage({ id: "zbot.delegation.revisionPlaceholder" })}
        onChange={(event) => editor.setState({ text: event.target.value })}
      />
      {previous && (
        <p role="status" className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id: checking ? "zbot.delegation.checkPrevious" : "zbot.delegation.draftKept",
          })}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={sending || (!checking && !text.trim())}
          onClick={() => void send()}
        >
          {intl.formatMessage({
            id: checking
              ? "zbot.work.refresh"
              : previous
                ? "zbot.delegation.submitNew"
                : "zbot.delegation.revision",
          })}
        </Button>
      </div>
    </div>
  );
}

export function ZbotDelegations(props: {
  editor?: RevisionEditor;
  core?: ZbotSessionRef;
  service: IZbotService;
  delegations: readonly ZbotDelegation[];
  history?: readonly ZbotDelegation[];
  onOpenSession(session: ZbotSessionRef): void;
  onChanged(): Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const [local] = useState(createRevisionDraft);
  const editor = props.editor ?? local;
  const expanded = useStore(editor, (state) => state?.key);
  const setExpanded = (key: string | null) =>
    editor.setState(
      key ? { key, form: Symbol(), text: "", sending: false, attempt: null, previous: null } : null,
      true,
    );
  if (!props.delegations.length)
    return (
      <p className="px-2 py-4 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "zbot.delegations.empty" })}
      </p>
    );
  return (
    <ul className="flex flex-col gap-1" data-testid="zbot-delegation-list">
      {props.delegations.map((delegation) => {
        const key = revisionKey(delegation, props.core);
        const isOpen = expanded === key;
        return (
          <li
            key={delegation.id}
            className="rounded-lg px-2 py-1.5 transition-colors hover:bg-hover"
            data-testid="zbot-delegation"
          >
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left"
                aria-expanded={isOpen}
                onClick={() => setExpanded(isOpen ? null : key)}
              >
                <ChevronRight
                  className={
                    "mt-1 size-3.5 shrink-0 text-foreground-subtle transition-transform " +
                    (isOpen ? "rotate-90" : "")
                  }
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-base text-foreground">
                    {delegation.revisionOf
                      ? `${intl.formatMessage({ id: "zbot.delegation.revisionOf" })} · `
                      : ""}
                    {delegation.title}
                  </span>
                  <span className="block truncate text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({ id: `zbot.status.${delegation.status}` })}
                    {delegation.attention?.message ? ` · ${delegation.attention.message}` : ""}
                  </span>
                </span>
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
                onClick={() => setExpanded(key)}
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
                    editor={editor}
                    service={props.service}
                    delegation={delegation}
                    history={props.history ?? props.delegations}
                    onRefresh={props.onChanged}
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

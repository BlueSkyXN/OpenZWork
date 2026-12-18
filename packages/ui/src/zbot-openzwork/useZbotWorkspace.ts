import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { createUuid, resolveWorkspaceKey } from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ZbotEntryProps, ZbotSessionRef, ZbotTaskNavigation } from "./contract.js";
import { useZbot } from "./useZbot.js";

type Target = ZbotEntryProps & {
  activeTaskId?: string | null;
  mobile?: boolean;
  inChat?: boolean;
  showChat?: () => void;
  openRemote?: (ref: ZbotSessionRef) => Promise<void>;
  openAutomations?: () => void;
};

export function useZbotWorkspace(target: Target) {
  const api = useZbot(target);
  const { intl } = useZCodeIntl();
  const { overview, service, refresh } = api;
  const enabled = Boolean(overview?.enabled && service);
  const nav = useRef<ZbotTaskNavigation | null>(null);
  const [first, setFirst] = useState(false);
  const [requested, request] = useState<boolean | null>(null);
  const [wide, setWide] = useState(false);
  // 首发不借用当前项目草稿。输入时只刷新 Welcome，切换工作台时仍保留同一份内容。
  const draft = useRef({ text: "", id: "" });
  const [sending, setSending] = useState(false);
  const composing = useRef(false);
  const currentKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const active = (s?: ZbotSessionRef) =>
    !!s &&
    target.inChat !== false &&
    s.sessionId === target.activeTaskId &&
    resolveWorkspaceKey(s) === currentKey;
  const core = overview?.core?.session;
  const empty = enabled && first && !core;
  const primary = empty || (enabled && active(core));
  const name = primary ? "Zbot" : overview?.companions?.find((a) => active(a.session))?.name;
  const docked = wide && !target.mobile && target.inChat !== false;
  const visible = enabled && (requested ?? (primary && docked && !empty));
  const dismiss = useCallback(() => {
    setFirst(false);
    request(null);
  }, []);
  useLayoutEffect(() => {
    dismiss();
  }, [currentKey, target.activeTaskId, service, dismiss]);
  useLayoutEffect(() => {
    if (target.inChat === false || !enabled) dismiss();
  }, [target.inChat, enabled, dismiss]);
  useLayoutEffect(() => {
    draft.current = { text: "", id: "" };
  }, [service]);
  const open = async (ref: ZbotSessionRef) => {
    try {
      if (nav.current) {
        const result = await nav.current(ref.workspacePath, ref.sessionId, ref.workspaceIdentity);
        if (result.status !== "opened") {
          if (
            result.reason === "project.navigation-cancelled" ||
            result.reason === "project.remote-notified"
          )
            return;
          throw new Error("zbot.session.unreachable");
        }
      } else if (target.openRemote) await target.openRemote(ref);
      else throw new Error("zbot.session.unreachable");
      dismiss();
    } catch {
      void refresh();
      toast(intl.formatMessage({ id: "zbot.session.unreachable" }), { variant: "warning" });
    }
  };
  const start = async () => {
    const submitted = draft.current;
    if (!service || !submitted.text.trim() || sending || composing.current) return;
    composing.current = true;
    setSending(true);
    try {
      const result = await service.startCore({
        prompt: submitted.text.trim(),
        requestId: submitted.id,
      });
      if (!result.session) throw new Error("zbot.start.failed");
      if (draft.current === submitted && result.creation === "created")
        draft.current = { text: "", id: "" };
      await open(result.session);
      void refresh();
    } catch {
      toast(intl.formatMessage({ id: "zbot.start.failed" }), { variant: "warning" });
    } finally {
      composing.current = false;
      setSending(false);
    }
  };
  return {
    ...api,
    nav,
    enabled,
    active,
    primary,
    name,
    empty,
    open,
    docked,
    visible,
    setWide,
    dismiss,
    request,
    mobile: target.mobile,
    isWebRemoteControl: target.isWebRemoteControl,
    openAutomations: target.openAutomations,
    initialDraft: () => draft.current.text,
    changeDraft: (text: string) => {
      draft.current = { text, id: createUuid() };
    },
    sending,
    start,
    openCore: () => {
      if (core) {
        void open(core);
        return;
      }
      target.showChat?.();
      setFirst(true);
      request(null);
    },
    manage: () => {
      target.showChat?.();
      request(true);
      void refresh();
    },
  };
}
export type ZbotWorkspaceState = ReturnType<typeof useZbotWorkspace>;
export const Workspace = createContext<ZbotWorkspaceState | null>(null);
export const useZbotSurface = () => useContext(Workspace);

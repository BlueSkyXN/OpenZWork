import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { createUuid, resolveWorkspaceKey } from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ZbotEntryProps, ZbotSessionRef, ZbotTaskNavigation } from "./contract.js";
import { useZbot } from "./useZbot.js";
import { createRevisionDraft, revisionKey } from "./revisionDraft.js";

type Target = ZbotEntryProps & {
  activeTaskId?: string | null;
  draftFocusVersion?: number;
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
  const enterMobileChat = useRef<(() => void) | null>(null);
  const [first, setFirst] = useState(false);
  const [requested, setRequested] = useState<boolean | null>(null);
  const [revision] = useState(createRevisionDraft);
  const request = useCallback(
    (open: boolean | null) => {
      if (open === false) revision.setState(null, true);
      setRequested(open);
    },
    [revision],
  );
  const [wide, setWide] = useState(false);
  // 首发不借用当前项目草稿。输入时只刷新 Welcome，切换工作台时仍保留同一份内容。
  const draft = useRef({ text: "", id: "" });
  const [sending, setSending] = useState(false);
  const [existing, setExisting] = useState<ZbotSessionRef>();
  const visit = useRef(Symbol());
  const composing = useRef(false);
  const currentKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const active = (s?: ZbotSessionRef) =>
    !!s &&
    target.inChat !== false &&
    s.sessionId === target.activeTaskId &&
    resolveWorkspaceKey(s) === currentKey;
  const core = overview?.core?.session;
  // 其他窗口先建好会话时，本窗口仍拥有这份未提交的首发草稿。
  const empty = enabled && first;
  const destination = core ?? existing;
  const primary = empty || (enabled && active(core));
  const name = primary ? "Zbot" : overview?.companions?.find((a) => active(a.session))?.name;
  const docked = wide && !target.mobile && target.inChat !== false;
  const visible = enabled && (requested ?? (primary && docked && !empty));
  const hide = useCallback(() => {
    visit.current = Symbol();
    setFirst(false);
    setRequested(null);
  }, []);
  const dismiss = useCallback(() => {
    revision.setState(null, true);
    hide();
  }, [hide, revision]);
  useLayoutEffect(() => {
    dismiss();
  }, [
    currentKey,
    target.activeTaskId,
    target.draftFocusVersion,
    target.workspaceRemoteSessionId,
    target.isWebRemoteControl,
    service,
    dismiss,
  ]);
  useLayoutEffect(() => {
    if (target.inChat === false) dismiss();
    else if (!enabled) hide();
  }, [target.inChat, enabled, dismiss, hide]);
  useLayoutEffect(() => {
    // 停用返回空总览，不能按它推断原交付已删除。重新启用时再核对原核心、命令与目标。
    const form = revision.getState();
    if (
      form &&
      overview?.enabled &&
      !overview.delegations.some((row) => revisionKey(row, core) === form.key)
    )
      revision.setState(null, true);
  }, [core, overview, revision]);
  useLayoutEffect(() => {
    draft.current = { text: "", id: "" };
    setExisting(undefined);
    return () => {
      visit.current = Symbol();
      revision.setState(null, true);
    };
  }, [service, revision]);
  const open = async (ref: ZbotSessionRef, onOpened?: () => void) => {
    try {
      const result = await nav.current?.(ref.workspacePath, ref.sessionId, ref.workspaceIdentity);
      if (result?.status !== "opened") {
        if (
          result?.reason === "project.navigation-cancelled" ||
          result?.reason === "project.remote-notified"
        )
          return;
        // Host 的会话引用可能早于项目树。只在缺行或首页没有侧栏时使用配对工作区切换器。
        if (!target.openRemote || (result && result.reason !== "project.task-not-found"))
          throw new Error("zbot.session.unreachable");
        await target.openRemote(ref);
        if (resolveWorkspaceKey(ref) === currentKey) enterMobileChat.current?.();
      }
      onOpened?.();
      dismiss();
    } catch {
      void refresh();
      toast(intl.formatMessage({ id: "zbot.session.unreachable" }), { variant: "warning" });
    }
  };
  const resume = async (copy: boolean) => {
    if (!destination || composing.current) return;
    const submitted = draft.current;
    const page = visit.current;
    if (copy && submitted.text.trim()) {
      try {
        await navigator.clipboard.writeText(submitted.text);
      } catch {
        return false;
      }
    }
    if (visit.current === page && submitted === draft.current)
      await open(destination, () => {
        if (draft.current === submitted) draft.current = { text: "", id: "" };
        setExisting(undefined);
      });
    return true;
  };
  const start = async () => {
    const submitted = draft.current;
    if (!service || destination || !submitted.text.trim() || sending || composing.current) return;
    const page = visit.current;
    composing.current = true;
    setSending(true);
    try {
      const result = await service.startCore({
        prompt: submitted.text.trim(),
        requestId: submitted.id,
      });
      if (!result.session) throw new Error("zbot.start.failed");
      if (draft.current !== submitted) return;
      if (result.creation === "created") draft.current = { text: "", id: "" };
      else if (result.creation === "existing") setExisting(result.session);
      // 仅创建成功且用户仍停留在首发页时跳转。已有会话的回执没有接纳这条消息。
      if (visit.current === page && result.creation === "created") {
        // 即使导航失败，已接纳的首发也不能再次提交或覆盖剪贴板。
        dismiss();
        await open(result.session);
      }
      void refresh();
    } catch {
      if (visit.current === page)
        toast(intl.formatMessage({ id: "zbot.start.failed" }), { variant: "warning" });
    } finally {
      composing.current = false;
      setSending(false);
    }
  };
  return {
    ...api,
    nav,
    enterMobileChat,
    enabled,
    active,
    primary,
    name,
    empty,
    open,
    docked,
    visible,
    revision,
    setWide,
    dismiss,
    request,
    mobile: target.mobile,
    isWebRemoteControl: target.isWebRemoteControl,
    workspaceRemoteSessionId: target.workspaceRemoteSessionId,
    openAutomations: target.openAutomations,
    initialDraft: () => draft.current.text,
    changeDraft: (text: string) => {
      draft.current = { text, id: createUuid() };
    },
    sending,
    start,
    resume,
    hasDestination: !sending && Boolean(destination),
    openCore: () => {
      if (destination && !draft.current.text.trim()) {
        void open(destination);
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

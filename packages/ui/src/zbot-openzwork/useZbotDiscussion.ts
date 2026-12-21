import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  IZbotService,
  ZbotDiscussion,
  ZbotDiscussionSource,
  ZbotDiscussionTarget,
} from "./contract.js";
import { createUuid, resolveWorkspaceKey, type ConversationSelectionText } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import type { MentionItem } from "@/mentions/mentionTypes.js";
import {
  discussionKey,
  encodeIntent,
  readIntent,
  type DiscussionIntent,
} from "./discussionDraft.js";
export { discussionKey } from "./discussionDraft.js";

interface Scope {
  service: IZbotService;
  source: ZbotDiscussionSource;
  draftScopeToken?: symbol;
}
const matches = (a: ZbotDiscussionSource, b: ZbotDiscussionSource) =>
  a.sessionId === b.sessionId && resolveWorkspaceKey(a) === resolveWorkspaceKey(b);

export function useZbotDiscussion(params: {
  service?: IZbotService;
  sessionId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  isWebRemoteControl?: boolean;
  draftScopeToken?: symbol;
  hasExplicitQuotes?: boolean;
  intent?: string;
  onIntent: (value?: string) => void;
}) {
  const {
    service,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    isWebRemoteControl,
    draftScopeToken,
  } = params;
  const scope = useMemo<Scope | null>(
    () =>
      service && sessionId && (!remoteSessionId || isWebRemoteControl)
        ? { service, source: { workspacePath, workspaceIdentity, sessionId }, draftScopeToken }
        : null,
    [
      service,
      workspacePath,
      workspaceIdentity,
      sessionId,
      remoteSessionId,
      isWebRemoteControl,
      draftScopeToken,
    ],
  );
  const plugins = usePluginManagementStore((s) => s.plugins);
  const [snapshot, setSnapshot] = useState<{ scope: Scope; history: ZbotDiscussion[] } | null>(
    null,
  );
  const { intent: raw, onIntent } = params;
  const selection = useMemo(() => (scope ? readIntent(scope.source, raw) : null), [scope, raw]);
  const save = useCallback(
    (data: DiscussionIntent) => {
      if (!scope) return;
      onIntent(encodeIntent(scope.source, data));
    },
    [scope, onIntent],
  );
  const [error, setError] = useState<{ scope: Scope; id: string } | null>(null);
  const [revision, refresh] = useState(0);

  // 只在发起本轮的输入框暂存引用意图。桌面或手机重读历史不会替另一端选择引文。
  const [next, setNext] = useState<{ scope: Scope; id: string } | null>(null);
  const pending = useRef<{ scope: Scope; id: string; fingerprint: string } | null>(null);
  // 切走时撤销旧输入框的回执写入资格，提交本身仍由发起它的草稿结算。
  useLayoutEffect(
    () => () => {
      pending.current = null;
    },
    [scope],
  );
  const sequence = useRef(0);
  useEffect(() => {
    if (!scope) return;
    let alive = true;
    const read = async () => {
      const seq = ++sequence.current;
      try {
        const history = await scope.service.getDiscussions(scope.source);
        if (alive && seq === sequence.current) setSnapshot(history ? { scope, history } : null);
      } catch {
        if (alive && seq === sequence.current) setSnapshot(null);
      }
    };
    const sub = scope.service.onDidChangeDiscussion?.((source) => {
      if (matches(source, scope.source)) void read();
    });
    const config = scope.service.onDidChange?.(() => void read());
    void read();
    return () => {
      alive = false;
      sub?.dispose();
      config?.dispose();
    };
  }, [scope, plugins, revision]);
  const targets = useMemo(() => selection?.targets ?? [], [selection]);
  const toggle = useCallback(
    (item: ZbotDiscussionTarget) => {
      if (!scope || !selection) return;
      const filtered = targets.filter((t) => discussionKey(t) !== discussionKey(item));
      if (filtered.length === targets.length) {
        if (filtered.length >= 8) return;
        filtered.push(item);
      }
      setError(null);
      setNext(null);
      save({ targets: filtered, quote: selection.quote });
    },
    [scope, selection, targets, save],
  );
  const history = snapshot?.scope === scope ? snapshot.history : [];
  const chosen = selection?.quote;
  const current = chosen
    ? history.find((d) => d.requestId === chosen.id)
    : next?.scope === scope &&
        !targets.length &&
        !params.hasExplicitQuotes &&
        history[0]?.requestId === next.id
      ? history[0]
      : undefined;
  const reply = chosen
    ? current?.replies[chosen.index]
    : current?.replies.length === 1
      ? current.replies[0]
      : current?.replies.find((r) => r.kind === "core");
  const continuation = useMemo(
    () =>
      reply?.status === "completed" && reply.answer
        ? ({
            text: reply.answer,
            senderName: reply.name,
            messageId: reply.commandId,
          } satisfies ConversationSelectionText)
        : undefined,
    [reply],
  );
  const blocked = !selection || snapshot?.scope !== scope || Boolean(chosen && !continuation);
  const submit = useCallback(
    async (
      text: string,
      quotes: readonly ConversationSelectionText[],
      hasOtherContent: boolean,
    ) => {
      if (blocked || !scope || !targets.length) return false;
      const question = [
        text,
        ...quotes.map((q) =>
          JSON.stringify({ quote: q.text, ...(q.comment ? { comment: q.comment } : {}) }),
        ),
      ]
        .filter(Boolean)
        .join("\n");
      if (hasOtherContent || !text || question.length > 32000) {
        setError({ scope, id: hasOtherContent ? "unsupported" : !text ? "empty" : "tooLong" });
        return false;
      }
      const fingerprint = JSON.stringify([targets.map(discussionKey), question]);
      const retry = pending.current;
      const id =
        retry?.scope === scope && retry.fingerprint === fingerprint ? retry.id : createUuid();
      pending.current = { scope, id, fingerprint };
      try {
        await scope.service.startDiscussion({
          source: scope.source,
          requestId: id,
          targets,
          question,
        });
        if (pending.current?.id !== id) return true;
        pending.current = null;
        // V4 草稿随 claim / restore / finalize 一起结算，异步回执不能改写后来输入的收件人。
        setNext({ scope, id });
        setError(null);
        refresh((x) => x + 1);
        return true;
      } catch {
        if (pending.current?.id === id) setError({ scope, id: "error" });
        return false;
      }
    },
    [scope, targets, blocked],
  );
  const quote = useCallback(
    (d: ZbotDiscussion, index: number) => {
      if (!d.replies[index]?.answer || !scope) return;
      setNext(null);
      save({ targets, quote: { id: d.requestId, index } });
      setError(null);
    },
    [scope, save, targets],
  );
  const clearNext = useCallback(() => {
    setNext((active) => (active === next ? null : active));
    if (chosen) save({ targets });
  }, [next, chosen, save, targets]);
  const discard = useCallback(() => {
    save({ targets: [] });
    setError(null);
    setNext(null);
  }, [save]);
  if (!scope || (snapshot?.scope !== scope && raw === undefined)) return null;
  return {
    scope,
    submittedId: next?.scope === scope ? next.id : undefined,
    targets,
    toggle,
    submit,
    quote,
    continuation,
    clearNext,
    discard,
    history,
    blocked,
    manual: Boolean(chosen),
    question: current?.question,
    refresh: () => refresh((v) => v + 1),
    error: error?.scope === scope ? error.id : null,
  };
}

export type DiscussionState = NonNullable<ReturnType<typeof useZbotDiscussion>>;
export const DiscussionContext = createContext<DiscussionState | null>(null);

export function useCurrentDiscussion(edit: boolean, hasExplicitQuotes: boolean) {
  const state = useContext(DiscussionContext);
  if (edit || !state) return null;
  return hasExplicitQuotes && !state.manual ? { ...state, continuation: undefined } : state;
}

export function useDiscussionTargets(open: boolean, query: string) {
  const discussion = useContext(DiscussionContext);
  const scope = discussion?.scope;
  const [result, setResult] = useState<{
    scope: Scope;
    query: string;
    rows: ZbotDiscussionTarget[];
    failed: boolean;
  } | null>(null);
  useEffect(() => {
    if (!open || !scope) {
      setResult(null);
      return;
    }
    let stale = false;
    void scope.service.listDiscussionTargets(scope.source, query).then(
      (rows) => {
        if (!stale) setResult({ scope, query, rows, failed: false });
      },
      () => {
        if (!stale) setResult({ scope, query, rows: [], failed: true });
      },
    );
    return () => {
      stale = true;
    };
  }, [scope, open, query]);
  return scope && result?.scope === scope && result.query === query ? result : null;
}

/** 选择时按当前面板中的对象身份分流。粘贴的文本、文件和扩展同名条目都不能发起请教。 */
export function useDiscussionMentions(active: boolean, query: string) {
  const discussion = useContext(DiscussionContext);
  const result = useDiscussionTargets(active, query);
  const { intl } = useZCodeIntl();
  const selected = discussion?.targets;
  const toggle = discussion?.toggle;
  return useMemo(() => {
    const lookup = new Map<MentionItem, ZbotDiscussionTarget>();
    const items: MentionItem[] = [];
    let prefer = false;
    // 普通会话与文件同名时，不能因回车选中文件的习惯把问题发给另一个会话。
    const prefix = query.trim().toLocaleLowerCase();
    const rank = (target: ZbotDiscussionTarget) => {
      if (!prefix || target.kind === "session") return 0;
      const name = target.name.toLocaleLowerCase();
      return name === prefix ? 2 : Number(name.startsWith(prefix));
    };
    if (active && result && selected)
      for (const t of [...result.rows].sort((a, b) => rank(b) - rank(a))) {
        if (selected.some((item) => discussionKey(item) === discussionKey(t))) continue;
        if (!query && items.length >= 4) break;
        const item: MentionItem = {
          id: "zbot-invite-" + t.kind + "-" + (t.session?.sessionId ?? "core"),
          label: t.name,
          description: intl.formatMessage({ id: "zbot.discuss." + t.kind }),
          category: "extensions",
          value: t.name,
          markdown: "",
          disabled: selected.length >= 8,
        };
        if (!items.length) prefer = !item.disabled && rank(t) > 0;
        lookup.set(item, t);
        items.push(item);
      }
    return {
      groups: items.length
        ? [
            {
              id: "zbot-discuss",
              prefer,
              title: intl.formatMessage({ id: "zbot.discuss.invite" }),
              showHeader: true,
              items,
              loading: false,
              errorText: null,
              emptyText: "",
            },
          ]
        : [],
      getAction: (item: MentionItem) => {
        const target = lookup.get(item);
        return target && toggle ? () => toggle(target) : undefined;
      },
    };
  }, [active, query, result, selected, toggle, intl]);
}

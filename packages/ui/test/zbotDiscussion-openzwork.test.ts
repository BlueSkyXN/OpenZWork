// @vitest-environment jsdom
// OZ-F015 · ZB-29/30：请教不改变普通引用，回执与草稿隔离在各自的项目会话。
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement, useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Emitter } from "@zcode/rpc";
import type {
  IZbotService,
  ZbotDiscussionSource,
  ZbotDiscussionTarget,
  ZbotDiscussion,
} from "@zcode/services";
import { clearConversationSelectionReferenceScope } from "@/lib/conversationSelectionReference.js";
import {
  DiscussionContext,
  useZbotDiscussion,
  useDiscussionMentions,
} from "@/zbot-openzwork/useZbotDiscussion.js";
import { ZbotTimeline, positionDiscussions } from "@/zbot-openzwork/ZbotTimeline.js";
import { readIncoming } from "@/zbot-openzwork/ZbotIncoming.js";
import { ZBOT_PLUGIN_ID, ZBOT_DISCUSSION_PREFIX } from "@zcode/shared";
import { encodeIntent } from "@/zbot-openzwork/discussionDraft.js";
import { persistV4ComposerDraft, readV4ComposerDraft } from "@/v4/composer/composerDraftStore.js";

vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));
vi.mock("@/store/pluginManagementStore.js", () => ({ usePluginManagementStore: () => null }));

const source = { workspacePath: "/a", sessionId: "a", workspaceIdentity: "a-identity" };
const worker: ZbotDiscussionTarget = {
  kind: "companion",
  name: "质量助理",
  session: { workspacePath: "/worker", sessionId: "worker", sourceServerId: "local" },
};
const other: ZbotDiscussionTarget = {
  kind: "session",
  name: "质量助理",
  session: { workspacePath: "/b", sessionId: "other", sourceServerId: "local" },
};
const record: ZbotDiscussion = {
  question: "检查",
  createdAt: 0,
  requestId: "req",
  replies: [{ ...worker, status: "completed", commandId: "reply-1", answer: "检查草稿" }],
};

// 模拟 V4 草稿所有者的结算，生产 Hook 不另存一份收件人。
function useDraftDiscussion(
  props: Omit<Parameters<typeof useZbotDiscussion>[0], "intent" | "onIntent">,
) {
  const [intent, onIntent] = useState<string>();
  const state = useZbotDiscussion({ ...props, intent, onIntent });
  if (!state) return null;
  return {
    ...state,
    submit: async (...args: Parameters<typeof state.submit>) => {
      const ok = await state.submit(...args);
      if (ok) onIntent(undefined);
      return ok;
    },
  };
}

function fixture() {
  const change = new Emitter<ZbotDiscussionSource>();
  const getDiscussions = vi.fn(
    async (_source: ZbotDiscussionSource): Promise<ZbotDiscussion[] | null> => [],
  );
  const startDiscussion = vi.fn(async () => record);
  const service = {
    getDiscussions,
    startDiscussion,
    onDidChangeDiscussion: change.event,
    listDiscussionTargets: vi.fn(async () => [worker, other]),
    onDidChange: () => ({ dispose() {} }),
  } as unknown as IZbotService;
  return { service, getDiscussions, startDiscussion, change };
}
afterEach(() => {
  cleanup();
  clearConversationSelectionReferenceScope(source.sessionId, source.workspaceIdentity);
});

it("原生 @ 只接受面板选中的对象，同名引用与粘贴文本不会变成收件人", async () => {
  const h = fixture();
  const chat = renderHook(() => useDraftDiscussion({ service: h.service, ...source }));
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  const scope = chat.result.current!;
  const menu = renderHook(() => useDiscussionMentions(true, "质量"), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(DiscussionContext.Provider, { value: scope }, children),
  });
  await waitFor(() => expect(menu.result.current.groups[0]?.items.length).toBe(2));
  expect(menu.result.current.groups[0]?.prefer).toBe(true);
  const items = menu.result.current.groups[0]!.items;
  expect(menu.result.current.getAction({ ...items[0]! })).toBeUndefined();
  act(() => menu.result.current.getAction(items[1]!)!());
  expect(chat.result.current!.targets).toEqual([other]);
  act(() => chat.result.current!.toggle(other));
  expect(chat.result.current!.targets).toHaveLength(0);
  expect(await chat.result.current!.submit("普通消息", [], false)).toBe(false);
  expect(h.startDiscussion).not.toHaveBeenCalled();
});

it("同名普通会话仍可手选，但不抢占原生 @ 引用的首选项", async () => {
  const h = fixture();
  vi.mocked(h.service.listDiscussionTargets).mockResolvedValue([other]);
  const chat = renderHook(() => useDraftDiscussion({ service: h.service, ...source }));
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  const scope = chat.result.current!;
  const menu = renderHook(() => useDiscussionMentions(true, "质量"), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(DiscussionContext.Provider, { value: scope }, children),
  });
  await waitFor(() => expect(menu.result.current.groups[0]?.items).toHaveLength(1));
  expect(menu.result.current.groups[0]?.prefer).toBe(false);
  act(() => menu.result.current.getAction(menu.result.current.groups[0]!.items[0]!)!());
  expect(chat.result.current?.targets).toEqual([other]);
});

it("第一条会话的迟到回执不清掉第二条会话刚选定的请教结果", async () => {
  const h = fixture();
  const first = Promise.withResolvers<ZbotDiscussion>();
  h.startDiscussion.mockReturnValueOnce(first.promise);
  const chat = renderHook(
    (sessionId) => {
      const origin = { ...source, sessionId };
      return useZbotDiscussion({
        ...origin,
        service: h.service,
        intent: encodeIntent(origin, { targets: [worker] }),
        onIntent: vi.fn(),
      });
    },
    { initialProps: "a" },
  );
  await waitFor(() => expect(chat.result.current?.blocked).toBe(false));
  const waiting = chat.result.current!.submit("旧问题", [], false);
  chat.rerender("b");
  await waitFor(() => expect(chat.result.current?.blocked).toBe(false));
  await act(async () => {
    expect(await chat.result.current!.submit("新问题", [], false)).toBe(true);
  });
  const id = chat.result.current?.submittedId;
  expect(id).toBeTruthy();
  await act(async () => {
    first.resolve(record);
    expect(await waiting).toBe(true);
  });
  expect(chat.result.current?.submittedId).toBe(id);
});

it("请教只发正文和显式引文，失败可原样重试，成功后回到原项目并可引用", async () => {
  const h = fixture();
  const chat = renderHook(() => useDraftDiscussion({ service: h.service, ...source }));
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  act(() => chat.result.current!.toggle(worker));
  await act(async () => {
    expect(await chat.result.current!.submit("检查", [], true)).toBe(false);
  });
  expect(h.startDiscussion).not.toHaveBeenCalled();
  h.startDiscussion.mockRejectedValueOnce(new Error("offline"));
  const quote = [{ text: "这段", path: "/secret/file", senderId: "private" }];
  await act(async () => {
    expect(await chat.result.current!.submit("检查", quote, false)).toBe(false);
  });
  expect(chat.result.current?.targets).toHaveLength(1);
  h.getDiscussions.mockResolvedValue([record]);
  await act(async () => {
    expect(await chat.result.current!.submit("检查", quote, false)).toBe(true);
  });
  expect(h.startDiscussion.mock.calls[0]).toEqual(h.startDiscussion.mock.calls[1]);
  expect(h.startDiscussion).toHaveBeenCalledWith({
    source,
    requestId: expect.any(String),
    targets: [worker],
    question: '检查\n{"quote":"这段"}',
  });
  expect(chat.result.current?.targets).toEqual([]);
  const state = chat.result.current!;
  render(
    createElement(
      DiscussionContext.Provider,
      { value: state },
      createElement(ZbotTimeline, { records: state.history }),
    ),
  );
  expect(screen.getByTestId("zbot-discussion-answer").textContent).toContain("检查草稿");
  fireEvent.click(screen.getByTestId("zbot-discussion-quote"));
  expect(chat.result.current?.manual).toBe(true);
  expect(chat.result.current?.continuation).toMatchObject({
    senderName: "质量助理",
    text: "检查草稿",
  });
  act(() => chat.result.current!.clearNext());
  expect(chat.result.current?.continuation).toBeUndefined();
});

it("预选答复可移除，换收件人时不转发，手工引用优先", async () => {
  const h = fixture();
  let id = "";
  h.startDiscussion.mockImplementation(async (...args: unknown[]) => {
    id = (args[0] as { requestId: string }).requestId;
    return { ...record, requestId: id };
  });
  h.getDiscussions.mockImplementation(async () => (id ? [{ ...record, requestId: id }] : []));
  const chat = renderHook(
    (hasExplicitQuotes: boolean) =>
      useDraftDiscussion({ service: h.service, ...source, hasExplicitQuotes }),
    { initialProps: false },
  );
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  const ask = async () => {
    act(() => chat.result.current!.toggle(worker));
    await act(async () => {
      await chat.result.current!.submit("检查", [], false);
    });
    await waitFor(() => expect(chat.result.current?.continuation?.text).toBe("检查草稿"));
  };
  await ask();
  act(() => chat.result.current!.clearNext());
  expect(chat.result.current?.continuation).toBeUndefined();
  await ask();
  act(() => chat.result.current!.toggle(other));
  expect(chat.result.current?.continuation).toBeUndefined();
  act(() => chat.result.current!.toggle(other));
  expect(chat.result.current?.continuation).toBeUndefined();
  await ask();
  chat.rerender(true);
  expect(chat.result.current?.continuation).toBeUndefined();
});

it("远控共享服务切换工作区后忽略迟到的结果，空白草稿与 SSH 工作区不启用", async () => {
  const h = fixture(),
    late = Promise.withResolvers<ZbotDiscussion[]>();
  h.getDiscussions.mockReturnValueOnce(late.promise);
  const usePairedDiscussion = (s: ZbotDiscussionSource) =>
    useDraftDiscussion({
      service: h.service,
      ...s,
      isWebRemoteControl: true,
      remoteSessionId: "paired",
    });
  const chat = renderHook(usePairedDiscussion, { initialProps: source });
  chat.rerender({ ...source, workspaceIdentity: "different" });
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  await act(async () => {
    late.resolve([record]);
    h.change.fire(source);
  });
  expect(chat.result.current?.history).toEqual([]);
  expect(h.getDiscussions).toHaveBeenCalledTimes(2);
  const draft = renderHook(() => useDraftDiscussion({ service: h.service, workspacePath: "/a" }));
  const ssh = renderHook(() =>
    useDraftDiscussion({ service: h.service, ...source, remoteSessionId: "ssh" }),
  );
  expect(draft.result.current).toBeNull();
  expect(ssh.result.current).toBeNull();
});

it("收件人可先于正文保存，工作区身份和会话必须完全匹配，主动移除后才解锁", async () => {
  const h = fixture();
  const onIntent = vi.fn();
  const intent = encodeIntent(source, { targets: [worker] })!;
  const { workspacePath, workspaceIdentity, sessionId } = source;
  const saved = () => readV4ComposerDraft(workspacePath, workspaceIdentity, sessionId);
  persistV4ComposerDraft(workspacePath, workspaceIdentity, sessionId, {
    text: "",
    zbotIntent: intent,
  });
  expect(saved()?.zbotIntent).toBe(intent);
  persistV4ComposerDraft(workspacePath, workspaceIdentity, sessionId, {
    text: "帮我核实",
    zbotIntent: intent,
  });
  const chat = renderHook(
    (payload: string) =>
      useZbotDiscussion({ ...source, service: h.service, intent: payload, onIntent }),
    { initialProps: saved()!.zbotIntent! },
  );
  await waitFor(() => expect(chat.result.current?.blocked).toBe(false));
  expect(chat.result.current?.targets).toEqual([worker]);
  for (const invalid of [
    "",
    "{",
    encodeIntent({ ...source, sessionId: "other" }, { targets: [worker] })!,
    encodeIntent({ ...source, workspaceIdentity: "other" }, { targets: [worker] })!,
    encodeIntent(source, { targets: [worker, worker] })!,
  ]) {
    chat.rerender(invalid);
    expect(chat.result.current?.blocked).toBe(true);
    expect(chat.result.current?.targets).toEqual([]);
  }
  expect(onIntent).not.toHaveBeenCalled();
  act(() => chat.result.current?.discard());
  expect(onIntent).toHaveBeenCalledWith(undefined);
  persistV4ComposerDraft(workspacePath, workspaceIdentity, sessionId, { text: "" });
  expect(saved()).toBeNull();
});

it("离线、丢失的引用、禁用服务时保留请教意图，恢复后可继续", async () => {
  const h = fixture();
  const onIntent = vi.fn();
  const intent = encodeIntent(source, {
    targets: [worker],
    quote: { id: record.requestId, index: 0 },
  });
  h.getDiscussions.mockRejectedValueOnce(new Error("offline"));
  const chat = renderHook(() =>
    useZbotDiscussion({ ...source, service: h.service, intent, onIntent }),
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(chat.result.current?.blocked).toBe(true);
  await act(async () => h.change.fire(source));
  expect(chat.result.current?.blocked).toBe(true);
  h.getDiscussions.mockResolvedValue([record]);
  await act(async () => h.change.fire(source));
  expect(chat.result.current?.blocked).toBe(false);
  expect(chat.result.current?.continuation?.text).toBe("检查草稿");
  h.getDiscussions.mockResolvedValue(null);
  await act(async () => h.change.fire(source));
  expect(chat.result.current?.blocked).toBe(true);
  expect(await chat.result.current?.submit("问题", [], false)).toBe(false);
  expect(onIntent).not.toHaveBeenCalled();
  expect(h.startDiscussion).not.toHaveBeenCalled();
});

it("从时间线选择早期答复时锁定该轮，切换请教对象不暗带另一轮的汇总", async () => {
  const h = fixture();
  const newer = {
    ...record,
    createdAt: 35,
    requestId: "newer",
    replies: [{ ...record.replies[0]!, answer: "新一轮", commandId: "reply-2" }],
  };
  const earliest = { ...record, createdAt: 15 };
  const middle = { ...record, createdAt: 18, requestId: "middle" };
  const unit = (key: string, createdAt: number) => ({ key, visibleUserInputs: [{ createdAt }] });
  const grouped = positionDiscussions([unit("a", 10), unit("b", 20)], unit("tail", 30), [
    newer,
    middle,
    earliest,
  ]);
  expect(grouped.get("a")).toEqual([earliest, middle]);
  expect(grouped.get("tail")).toEqual([newer]);
  expect(grouped.has("b")).toBe(false);
  h.getDiscussions.mockResolvedValue([newer, middle, earliest]);
  const chat = renderHook(() => useDraftDiscussion({ ...source, service: h.service }));
  await waitFor(() => expect(chat.result.current?.history).toHaveLength(3));
  act(() => chat.result.current!.quote(earliest, 0));
  act(() => chat.result.current!.toggle(other));
  expect(chat.result.current?.continuation?.text).toBe("检查草稿");
  expect(chat.result.current?.manual).toBe(true);
  await act(async () => {
    await chat.result.current!.submit("怎么看", [chat.result.current!.continuation!], false);
  });
  expect(h.startDiscussion).toHaveBeenCalledWith(
    expect.objectContaining({ targets: [other], question: '怎么看\n{"quote":"检查草稿"}' }),
  );
});

it("只解包 Zbot 正式投递的请教消息，普通粘贴、同名扩展与不完整消息保留原文", () => {
  const body =
    ZBOT_DISCUSSION_PREFIX +
    JSON.stringify({ question: "帮我检查", replies: [{ name: "设计", answer: "建议收起" }] });
  const sender = { kind: "extension", pluginId: ZBOT_PLUGIN_ID, textOnly: true };
  expect(readIncoming({ ...sender, textOnly: false }, body)).toBeNull();
  expect(readIncoming(undefined, body)).toBeNull();
  expect(readIncoming({ kind: "pluginUi", pluginId: ZBOT_PLUGIN_ID }, body)).toBeNull();
  expect(readIncoming({ ...sender, pluginId: "zbot@another" }, body)).toBeNull();
  expect(readIncoming(sender, "请核对")).toBeNull();
  expect(readIncoming(sender, ZBOT_DISCUSSION_PREFIX + "{}")).toBeNull();
  expect(readIncoming(sender, body)).toEqual({
    question: "帮我检查",
    replies: [{ name: "设计", answer: "建议收起" }],
  });
});

it("修改新任务默认项目不丢当前会话的请教预选，更换输入框草稿则取消预选", async () => {
  const h = fixture();
  let requestId = "";
  h.startDiscussion.mockImplementation(async (...args: unknown[]) => {
    requestId = (args[0] as { requestId: string }).requestId;
    return { ...record, requestId };
  });
  h.getDiscussions.mockImplementation(async () => (requestId ? [{ ...record, requestId }] : []));
  const draft = Symbol("active session");
  const chat = renderHook(
    (props: { draftScopeKey: string; draftScopeToken: symbol }) =>
      useDraftDiscussion({ ...source, service: h.service, ...props }),
    { initialProps: { draftScopeKey: "new-project-a", draftScopeToken: draft } },
  );
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  act(() => chat.result.current!.toggle(worker));
  await act(async () => {
    await chat.result.current!.submit("检查", [], false);
  });
  await waitFor(() => expect(chat.result.current?.continuation?.text).toBe("检查草稿"));
  chat.rerender({ draftScopeKey: "new-project-b", draftScopeToken: draft });
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  expect(chat.result.current?.continuation?.text).toBe("检查草稿");
  chat.rerender({ draftScopeKey: "new-project-b", draftScopeToken: Symbol("replacement") });
  await waitFor(() => expect(chat.result.current).not.toBeNull());
  expect(chat.result.current?.continuation).toBeUndefined();
});

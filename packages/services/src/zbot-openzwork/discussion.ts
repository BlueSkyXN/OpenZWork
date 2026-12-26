import { createHash } from "node:crypto";
import { resolveWorkspaceKey, ZBOT_DISCUSSION_PREFIX } from "@zcode/shared";
import { SessionControlError, type AppTrustedContext } from "@zcode/session-control/contracts";
import type { AppControlServiceHandle } from "#src/app-control/contract.js";
import type {
  ZbotDiscussion,
  ZbotDiscussionInput,
  ZbotDiscussionPort,
  ZbotDiscussionReply,
  ZbotDiscussionSource,
  ZbotDiscussionTarget,
  ZbotSessionRef,
  ZbotStartInput,
  ZbotStartResult,
} from "./contract.js";
import { PREVIEW_LIMIT, type ZbotStore } from "./store.js";
import { finalReplyText } from "./command-reply.js";
import type { ZbotTrackerPorts } from "./tracking.js";
import { toAppRef, toRef } from "./session-refs.js";

interface Ports {
  host: string;
  generation: number;
  store: ZbotStore;
  verifyCore(): Promise<void>;
  client(write: boolean): Promise<{ handle: AppControlServiceHandle; context: AppTrustedContext }>;
  startCore(input: ZbotStartInput): Promise<ZbotStartResult & { commandId?: string }>;
  readCommandReply: ZbotTrackerPorts["readCommandReply"];
  signal: AbortSignal;
  current(): void;
  enabled(): Promise<boolean>;
  changed(source: ZbotDiscussionSource): void;
  now(): number;
}

/** 普通读取沿用启用状态缓存，准备选择或提交目标时重新确认开关。 */
export function createDiscussionPort(
  ports: (fresh: boolean) => Promise<Ports>,
  onDidChangeDiscussion: ZbotDiscussionPort["onDidChangeDiscussion"],
): ZbotDiscussionPort {
  // 停用会使旧观察者失去写回资格。重开后即使旧 RPC 仍在等待，也应按落盘命令恢复状态。
  const live = new Map<string, number>();
  return {
    onDidChangeDiscussion,
    async getDiscussionOrigin(recipient, commandId) {
      if (!commandId?.trim()) return null;
      const p = await ports(false);
      const target = origin(p, recipient);
      const d = p.store.discussions
        .received(commandId)
        .find(
          (d) =>
            d.origin?.session.sourceServerId === p.host &&
            d.replies.some(
              (r) => r.commandId === commandId && r.session && same(r.session, target),
            ),
        );
      return d?.origin ?? null;
    },
    async getDiscussions(source) {
      // 每个项目输入框都会查询入口。停用时只隐藏入口，提交与选择收件人仍由 Host 拒绝。
      const active = await ports(false).catch((error: unknown) => {
        if (error instanceof SessionControlError && error.code === "unavailable") return null;
        throw error;
      });
      return active ? discussionHistory(active, source, live) : null;
    },
    async listDiscussionTargets(source, query) {
      return listTargets(await ports(true), source, query);
    },
    async startDiscussion(input) {
      return beginDiscussion(await ports(true), input, live);
    },
  };
}

const key = (r: ZbotSessionRef) =>
  JSON.stringify([r.sourceServerId, resolveWorkspaceKey(r), r.sessionId]);
const same = (a: ZbotSessionRef, b: ZbotSessionRef) =>
  key(a) === key(b) && a.workspacePath === b.workspacePath;
const invalid = (): never => {
  throw new Error("zbot.discuss.unavailable");
};
const isAssistant = (p: Ports, r: ZbotSessionRef) =>
  p.store.findAssistantBySession(p.host, r.sessionId) ||
  p.store.companions.ownsSession(p.host, r) ||
  p.store.findAssistantByWorkspace(r.workspacePath);

function origin(p: Ports, source: ZbotDiscussionSource): ZbotSessionRef {
  if (!source?.workspacePath?.trim() || !source.sessionId?.trim()) return invalid();
  return {
    workspacePath: source.workspacePath,
    workspaceIdentity: source.workspaceIdentity,
    sessionId: source.sessionId,
    sourceServerId: p.host,
  };
}

/** 只使用 Host 确认的引用。标题相同的两条会话不能互换，跨来源也不能退回本机。 */
async function verify(p: Ports, ref: ZbotSessionRef) {
  if (ref.sourceServerId !== p.host) return invalid();
  const { handle, context } = await p.client(false);
  const result = await handle.service.control.readSession(context, {
    session: toAppRef(ref),
    view: "summary",
  });
  p.current();
  if (
    result.view !== "summary" ||
    result.summary.archived ||
    !same(toRef(result.summary.session, p.host), ref)
  )
    return invalid();
  return result.summary;
}

async function listTargets(p: Ports, source: ZbotDiscussionSource, query: string) {
  const from = origin(p, source);
  if (isAssistant(p, from)) return [];
  await verify(p, from);
  await p.verifyCore();
  p.current();
  const { handle, context } = await p.client(false);
  const term = query.trim().slice(0, 200);
  const targets: ZbotDiscussionTarget[] = [
    { kind: "core", name: "Zbot", session: p.store.getAssistant("core")?.session },
  ];
  for (const a of p.store.listAssistants()) {
    if (a.kind === "companion" && a.session?.sourceServerId === p.host)
      targets.push({ kind: "companion", name: a.profile.name || a.name, session: a.session });
  }
  const matches = targets.filter((t) => t.name.toLowerCase().includes(term.toLowerCase()));
  const seen = new Set([key(from)]);
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await handle.service.control.listSessions(context, {
      archived: "exclude",
      limit: 60,
      ...(term ? { query: term } : {}),
      ...(cursor ? { cursor } : {}),
    });
    p.current();
    for (const row of page.sessions) {
      const ref = toRef(row.session, p.host);
      if (
        row.archived ||
        ref.sourceServerId !== p.host ||
        seen.has(key(ref)) ||
        isAssistant(p, ref)
      )
        continue;
      seen.add(key(ref));
      matches.push({ kind: "session", name: row.title || ref.sessionId, session: ref });
      if (seen.size > 40) return matches;
    }
    cursor = page.nextCursor;
    if (!cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursor);
  return matches;
}

async function recipient(
  p: Ports,
  from: ZbotSessionRef,
  t: ZbotDiscussionTarget,
): Promise<ZbotDiscussionTarget> {
  if (t.kind === "core") {
    const current = p.store.getAssistant("core")?.session;
    if (t.session && (!current || !same(t.session, current))) return invalid();
    if (current) await verify(p, current);
    return { kind: "core", name: "Zbot", session: current };
  }
  const r = t.session;
  if (!r || r.sessionId === from.sessionId || r.sourceServerId !== p.host) return invalid();
  const summary = await verify(p, r);
  const session = toRef(summary.session, p.host);
  if (t.kind === "session" && !isAssistant(p, session))
    return { kind: t.kind, session, name: summary.title || r.sessionId };
  const bot = p.store.findAssistantBySession(p.host, r.sessionId);
  if (
    t.kind !== "companion" ||
    bot?.kind !== "companion" ||
    !bot.session ||
    !same(session, bot.session)
  )
    return invalid();
  return { kind: "companion", session, name: bot.profile.name || bot.name };
}

/** 观察回执时只认本次命令及同代正文。没有可确认的回合时保留不确定状态。 */
async function observe(p: Ports, r: ZbotDiscussionReply, wait: boolean) {
  const { session, commandId } = r;
  if (!session || !commandId) return;
  const { handle, context } = await p.client(false);
  do {
    const result = await handle.service.control.waitSessions(context, {
      operations: [{ session: toAppRef(session), commandId }],
      mode: "any",
      timeoutMs: wait ? 30_000 : 0,
    });
    p.current();
    const snap = result.operations.find(
      ({ operation: op }) =>
        op.commandId === commandId &&
        op.sessionId === session.sessionId &&
        same(toRef(op.session, p.host), session),
    );
    if (snap?.status === "completed") {
      const reply = await p.readCommandReply(session, commandId, snap.epoch, p.signal);
      const answer = reply && finalReplyText(reply);
      p.current();
      r.status = answer ? "completed" : "unknown";
      if (answer) r.answer = answer.slice(0, PREVIEW_LIMIT);
      return !!answer;
    }
    if (snap?.status === "failed" || snap?.status === "interrupted") {
      r.status = "failed";
      return true;
    }
    if (
      !snap ||
      snap.status === "unknown" ||
      snap.status === "idle" ||
      snap.status === "needs_attention" ||
      result.status === "cancelled"
    ) {
      r.status = "unknown";
      return;
    }
    if (!wait) return;
  } while (!p.signal.aborted);
}

// OZ-F015：另一个 Host 可能先确认了答复。迟到的查询即使没有覆盖数据库，
// 也不能用内存中的旧状态展示历史或决定跳过汇总。
function confirmedReply(local: ZbotDiscussionReply, saved?: ZbotDiscussionReply) {
  if (
    !local.commandId ||
    saved?.commandId !== local.commandId ||
    saved.kind !== local.kind ||
    !saved.session ||
    !local.session ||
    !same(saved.session, local.session)
  )
    return;
  if (saved.status === "completed" || saved.status === "failed") return saved;
}

async function discussionHistory(
  p: Ports,
  source: ZbotDiscussionSource,
  live: ReadonlyMap<string, number>,
) {
  const from = origin(p, source);
  if (isAssistant(p, from)) return null;
  const history = p.store.discussions.history(key(from));
  let queried = false;
  // 窗口重新打开时只核对已提交命令，不因读历史重新发问或触发汇总。
  for (const d of history) {
    if (live.get(d.requestId) === p.generation) continue;
    for (const [index, r] of d.replies.entries()) {
      if (r.status === "pending" && !r.commandId) r.status = "unknown";
      if (r.commandId && (r.status === "unknown" || r.status === "sent")) {
        queried = true;
        const confirmed = await observe(p, r, false).catch(() => {
          r.status = "unknown";
        });
        p.current();
        if (confirmed) p.store.discussions.saveReply(d.requestId, index, r);
      }
    }
  }
  if (queried) {
    const saved = new Map(p.store.discussions.history(key(from)).map((d) => [d.requestId, d]));
    for (const d of history) {
      const replies = saved.get(d.requestId)?.replies;
      d.replies = d.replies.map((r, i) => confirmedReply(r, replies?.[i]) ?? r);
    }
  }
  return history;
}

async function beginDiscussion(p: Ports, input: ZbotDiscussionInput, live: Map<string, number>) {
  const from = origin(p, input.source),
    question = input.question?.trim();
  if (
    !question ||
    question.length > 32_000 ||
    !Array.isArray(input.targets) ||
    !input.targets.length ||
    input.targets.length > 8 ||
    !input.requestId?.match(/^[a-zA-Z0-9_-]{1,100}$/) ||
    isAssistant(p, from)
  )
    return invalid();
  const identities = input.targets.map((t) =>
    t.kind === "core" ? "core" : t.session && key(t.session),
  );
  if (identities.includes(undefined) || new Set(identities).size !== identities.length)
    return invalid();
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([key(from), question, identities]))
    .digest("hex");
  const db = p.store.discussions;
  const prior = db.find(input.requestId, fingerprint);
  if (prior) return prior;
  const sourceSummary = await verify(p, from);
  const targets = await Promise.all(input.targets.map((t) => recipient(p, from, t)));
  p.current();
  const record: ZbotDiscussion = {
    origin: { session: from, title: sourceSummary.title?.trim() || "" },
    requestId: input.requestId,
    question,
    createdAt: p.now(),
    replies: targets
      .sort((a, b) => Number(a.kind === "core") - Number(b.kind === "core"))
      .map((t) => ({ ...t, status: "pending" })),
  };
  if (!db.claim(key(from), fingerprint, record)) return db.find(input.requestId, fingerprint)!;
  live.set(record.requestId, p.generation);
  const notify = (reply: ZbotDiscussionReply) => {
    p.current();
    db.saveReply(record.requestId, record.replies.indexOf(reply), reply);
    p.changed(input.source);
  };
  async function send(r: ZbotDiscussionReply, index: number, body: string) {
    try {
      if (!(await p.enabled())) return invalid();
      p.current();
      const requestId = "discussion-" + record.requestId + "-" + index;
      const prompt = ZBOT_DISCUSSION_PREFIX + body;
      if (r.kind === "core" && !r.session) {
        const result = await p.startCore({ prompt, requestId });
        p.current();
        if (result.creation === "unknown") {
          r.status = "unknown";
          return;
        }
        if (!result.session || result.creation === "rejected") return invalid();
        r.session = result.session;
        if (result.creation !== "existing") {
          if (!result.commandId) {
            r.status = "unknown";
            return;
          }
          r.commandId = result.commandId;
        }
      }
      if (!r.session) return invalid();
      if (!r.commandId) {
        const { handle, context } = await p.client(true);
        p.current();
        if (r.kind === "session") {
          if (isAssistant(p, r.session)) return invalid();
        } else {
          const assistant = p.store.findAssistantBySession(p.host, r.session.sessionId);
          if (
            assistant?.kind !== r.kind ||
            !assistant.session ||
            !same(assistant.session, r.session)
          )
            return invalid();
        }
        const result = await handle.service.control.sendToSession(context, {
          session: toAppRef(r.session),
          requestId,
          prompt,
          textOnly: true,
        });
        p.current();
        if (result.admission === "rejected") {
          r.status = "failed";
          return;
        }
        r.commandId = result.operation.commandId;
      }
      r.status = "sent";
      notify(r);
      await observe(p, r, true);
    } catch {
      r.status = r.commandId ? "unknown" : "failed";
    } finally {
      notify(r);
    }
  }
  async function run() {
    const members = record.replies.filter((r) => r.kind !== "core");
    await Promise.all(members.map((r, i) => send(r, i, JSON.stringify({ question }))));
    p.current();
    const core = record.replies.find((r) => r.kind === "core");
    if (!core) return;
    // 同一请求可能已不在最近 12 轮里。只有发起方能按请求指纹取齐全部正文并提交一次汇总。
    const saved = db.find(record.requestId, fingerprint);
    const answers = members.flatMap((member, i) => {
      const reply = confirmedReply(member, saved?.replies[i]);
      return reply?.status === "completed" && reply.answer
        ? [{ name: reply.name, answer: reply.answer }]
        : [];
    });
    if (answers.length !== members.length) {
      core.status = "skipped";
      notify(core);
      return;
    }
    await send(
      core,
      members.length,
      JSON.stringify({
        question,
        ...(members.length
          ? {
              task: "汇总以下答复，标明分歧并给出建议。",
              replies: answers,
            }
          : {}),
      }),
    );
  }
  void run()
    .catch(() => {
      // 关闭或停用后不能交回旧代次结果。下一次读取只核对已落盘的命令。
    })
    .finally(() => live.delete(record.requestId));
  p.changed(input.source);
  return structuredClone(record);
}

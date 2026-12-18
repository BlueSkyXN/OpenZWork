import type { Event } from "@zcode/rpc";
import type { ZbotSessionRef } from "./session-contract.js";

export type ZbotDiscussionSource = Omit<ZbotSessionRef, "sourceServerId">;

/** 名称只作展示。Host 根据会话身份与名册重新确定收件人。 */
export interface ZbotDiscussionTarget {
  kind: "session" | "companion" | "core";
  name: string;
  session?: ZbotSessionRef;
}

export interface ZbotDiscussionInput {
  requestId: string;
  source: ZbotDiscussionSource;
  question: string;
  targets: ZbotDiscussionTarget[];
}

export interface ZbotDiscussionReply extends ZbotDiscussionTarget {
  status: "pending" | "sent" | "completed" | "failed" | "unknown" | "skipped";
  commandId?: string;
  answer?: string;
}

export interface ZbotDiscussion {
  /** 仅由 Host 保存，投递给模型的正文不含来源路径或会话 ID。 */
  origin?: { session: ZbotSessionRef; title: string };
  requestId: string;
  question: string;
  createdAt: number;
  replies: ZbotDiscussionReply[];
}

export interface ZbotDiscussionPort {
  getDiscussionOrigin(
    recipient: ZbotDiscussionSource,
    commandId: string,
  ): Promise<ZbotDiscussion["origin"] | null>;
  /** 不支持请教的来源返回 null；查询不会创建任何助理或项目。 */
  getDiscussions(source: ZbotDiscussionSource): Promise<ZbotDiscussion[] | null>;
  listDiscussionTargets(
    source: ZbotDiscussionSource,
    query: string,
  ): Promise<ZbotDiscussionTarget[]>;
  startDiscussion(input: ZbotDiscussionInput): Promise<ZbotDiscussion>;
  readonly onDidChangeDiscussion: Event<ZbotDiscussionSource>;
}

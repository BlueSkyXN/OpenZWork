import type { DatabaseSync } from "node:sqlite";
import type { ZbotDiscussion, ZbotDiscussionReply } from "./contract.js";

export const DISCUSSION_SQL = `
  CREATE TABLE zbot_discussions (
    request_id TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    record TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX zbot_discussion_source ON zbot_discussions(origin, created_at DESC);`;

/** 这里只保存请教与回信，不复制项目历史，也不另设命令队列。 */
export class ZbotDiscussionStore {
  constructor(private readonly db: DatabaseSync) {}

  history(origin: string): ZbotDiscussion[] {
    return this.db
      .prepare(
        "SELECT record FROM zbot_discussions WHERE origin=? ORDER BY created_at DESC, rowid DESC LIMIT 12",
      )
      .all(origin)
      .map((row) => JSON.parse(String(row.record)) as ZbotDiscussion);
  }

  /** 按命令和收件人反查，无需把本地路径写进模型提示词。 */
  received(commandId: string): ZbotDiscussion[] {
    return this.db
      .prepare(
        "SELECT d.record FROM zbot_discussions d, json_each(d.record,'$.replies') r WHERE json_extract(r.value,'$.commandId')=?",
      )
      .all(commandId)
      .map((row) => JSON.parse(String(row.record)) as ZbotDiscussion);
  }

  find(requestId: string, fingerprint: string): ZbotDiscussion | undefined {
    const row = this.db
      .prepare("SELECT fingerprint, record FROM zbot_discussions WHERE request_id=?")
      .get(requestId);
    if (!row) return;
    if (row.fingerprint !== fingerprint) throw new Error("zbot.discuss.conflict");
    return JSON.parse(String(row.record)) as ZbotDiscussion;
  }

  claim(origin: string, fingerprint: string, record: ZbotDiscussion): boolean {
    return (
      this.db
        .prepare(
          "INSERT INTO zbot_discussions(request_id,origin,fingerprint,record,created_at) VALUES(?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING",
        )
        .run(record.requestId, origin, fingerprint, JSON.stringify(record), record.createdAt)
        .changes === 1
    );
  }

  /** 其他窗口可能刚恢复同轮答复。按命令合并单项，迟到的在途状态不能撤销终态。 */
  saveReply(requestId: string, index: number, reply: ZbotDiscussionReply): void {
    this.db
      .prepare(`UPDATE zbot_discussions SET record = json_set(record, @path, json(@reply))
      WHERE request_id = @request
        AND json_extract(record, @path || '.status') IN ('pending','sent','unknown')
        AND (json_extract(record, @path || '.commandId') IS NULL
          OR json_extract(record, @path || '.commandId') = @command)`)
      .run({
        request: requestId,
        path: `$.replies[${index}]`,
        command: reply.commandId ?? null,
        reply: JSON.stringify(reply),
      });
  }
}

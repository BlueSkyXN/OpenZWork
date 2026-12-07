import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ZbotAutomaticSettings,
  ZbotAutomaticUsage,
  ZbotDelegation,
  ZbotSessionRef,
} from "#src/zbot-openzwork/contract.js";

export const REPORT_WINDOW_MS = 60_000;
const CLAIM_MS = 90_000;
const MAX_EVENTS = 20;

export const AUTOMATIC_SQL = `
CREATE TABLE zbot_automatic_settings (
  id INTEGER PRIMARY KEY CHECK(id=1), reports_enabled INTEGER NOT NULL, daily_limit INTEGER NOT NULL
);
INSERT INTO zbot_automatic_settings VALUES(1,0,50);
CREATE TABLE zbot_automatic_turns (
  id TEXT PRIMARY KEY, day TEXT NOT NULL, at INTEGER NOT NULL, label TEXT NOT NULL, skipped INTEGER NOT NULL
);
CREATE INDEX zbot_turns_day ON zbot_automatic_turns(day, skipped);
CREATE TABLE zbot_reports (
  id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, target_source TEXT NOT NULL, target_session TEXT NOT NULL,
  events TEXT NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL,
  owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0, command_id TEXT
);
CREATE INDEX zbot_reports_state ON zbot_reports(state);
`;

export function inZbotTransaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function localUsageDay(time: number): string {
  const date = new Date(time);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

interface ReportEvent {
  title: string;
  sessionId: string;
  commandId: string;
  status: ZbotDelegation["status"];
  detail?: string;
}

export interface ClaimedReport {
  id: string;
  owner: string;
  assistantId: string;
  targetSource: string;
  targetSession: string;
  requestId: string;
  events: ReportEvent[];
  commandId?: string;
}

const activeReports = "state IN ('collecting','pending')";

/** 与委托共用一个连接。批次的认领、额度预占和回执均由 SQLite 写事务仲裁。 */
export class ZbotAutomaticStore {
  constructor(private readonly db: DatabaseSync) {}

  private settings(): ZbotAutomaticSettings {
    const row = this.db
      .prepare("SELECT reports_enabled, daily_limit FROM zbot_automatic_settings WHERE id=1")
      .get()!;
    return { reportsEnabled: row.reports_enabled === 1, dailyLimit: Number(row.daily_limit) };
  }

  usage(time: number): ZbotAutomaticUsage {
    const day = localUsageDay(time);
    return {
      ...this.settings(),
      day,
      used: this.count(day),
      skipped: this.db
        .prepare(
          "SELECT at,label FROM zbot_automatic_turns WHERE day=? AND skipped=1 ORDER BY at DESC,rowid DESC LIMIT 30",
        )
        .all(day)
        .map((r) => ({ at: Number(r.at), label: String(r.label) })),
    };
  }

  private count(day: string): number {
    return Number(
      this.db
        .prepare("SELECT count(*) AS n FROM zbot_automatic_turns WHERE day=? AND skipped=0")
        .get(day)!.n,
    );
  }

  configure(input: Partial<ZbotAutomaticSettings>, time: number): ZbotAutomaticUsage {
    if (input.reportsEnabled !== undefined && typeof input.reportsEnabled !== "boolean")
      throw new TypeError("Invalid reportsEnabled");
    if (
      input.dailyLimit !== undefined &&
      (!Number.isSafeInteger(input.dailyLimit) || input.dailyLimit < 1)
    )
      throw new RangeError("Invalid dailyLimit");
    return inZbotTransaction(this.db, () => {
      if (input.reportsEnabled !== undefined) {
        this.db
          .prepare("UPDATE zbot_automatic_settings SET reports_enabled=? WHERE id=1")
          .run(Number(input.reportsEnabled));
        if (!input.reportsEnabled) {
          this.db.exec(`DELETE FROM zbot_reports WHERE ${activeReports} AND owner IS NULL`);
          // 保留正在提交的认领以接收迟到回执，明确拒绝时仍能退回额度。
          this.db.exec(`UPDATE zbot_reports SET state='cancelled' WHERE ${activeReports}`);
        }
      }
      if (input.dailyLimit !== undefined)
        this.db
          .prepare("UPDATE zbot_automatic_settings SET daily_limit=? WHERE id=1")
          .run(input.dailyLimit);
      return this.usage(time);
    });
  }

  /** 调用方在写入委托状态的同一事务中调用。首次发送前合批；提交过的正文永远不再追加。 */
  enqueue(delegation: ZbotDelegation, recipient: ZbotSessionRef, time: number): void {
    if (!this.settings().reportsEnabled) return;
    const event: ReportEvent = {
      title: delegation.title,
      sessionId: delegation.target.sessionId,
      commandId: delegation.commandId,
      status: delegation.status,
    };
    const detail = delegation.attention?.message ?? delegation.preview;
    if (detail) event.detail = detail.slice(0, 600);
    const old = this.db
      .prepare(`SELECT id,events,due_at FROM zbot_reports WHERE state='collecting'
      AND assistant_id=? AND target_source=? AND target_session=? AND due_at>? ORDER BY rowid DESC LIMIT 1`)
      .get(delegation.assistantId, recipient.sourceServerId, recipient.sessionId, time);
    const events: ReportEvent[] = old ? JSON.parse(String(old.events)) : [];
    events.push(event);
    const due =
      delegation.status === "needs_attention"
        ? time
        : old
          ? Number(old.due_at)
          : time + REPORT_WINDOW_MS;
    const state = events.length >= MAX_EVENTS || due <= time ? "pending" : "collecting";
    if (old) {
      this.db
        .prepare("UPDATE zbot_reports SET events=?,due_at=?,state=? WHERE id=?")
        .run(JSON.stringify(events), due, state, String(old.id));
    } else {
      this.db
        .prepare(`INSERT INTO zbot_reports(id,assistant_id,target_source,target_session,events,due_at,state)
        VALUES(?,?,?,?,?,?,?)`)
        .run(
          randomUUID(),
          delegation.assistantId,
          recipient.sourceServerId,
          recipient.sessionId,
          JSON.stringify(events),
          due,
          state,
        );
    }
  }

  nextDue(): number | undefined {
    const row = this.db
      .prepare(
        `SELECT MIN(MAX(due_at,lease_until)) AS next FROM zbot_reports WHERE ${activeReports}`,
      )
      .get();
    return typeof row?.next === "number" ? row.next : undefined;
  }

  /** 崩溃后另一窗口可接手同一批次；迟到的旧租约不能提交或确认。 */
  claim(time: number): ClaimedReport | "skipped" | undefined {
    return inZbotTransaction(this.db, () => {
      const settings = this.settings();
      if (!settings.reportsEnabled) return undefined;
      const row = this.db
        .prepare(`SELECT * FROM zbot_reports WHERE ${activeReports}
        AND due_at<=? AND lease_until<=? ORDER BY rowid LIMIT 1`)
        .get(time, time);
      if (!row) return undefined;
      const id = String(row.id);
      const recipient = this.db
        .prepare("SELECT 1 FROM zbot_assistants WHERE id=? AND source_server_id=? AND session_id=?")
        .get(String(row.assistant_id), String(row.target_source), String(row.target_session));
      if (!recipient) {
        this.db.prepare("DELETE FROM zbot_reports WHERE id=?").run(id);
        return "skipped";
      }
      const events: ReportEvent[] = JSON.parse(String(row.events));
      const owner = randomUUID();
      this.db
        .prepare("UPDATE zbot_reports SET state='pending',owner=?,lease_until=? WHERE id=?")
        .run(owner, time + CLAIM_MS, id);
      return {
        id,
        owner,
        assistantId: String(row.assistant_id),
        targetSource: String(row.target_source),
        targetSession: String(row.target_session),
        requestId: `zbot-report/${id}/${row.attempt}`,
        events,
        ...(typeof row.command_id === "string" ? { commandId: row.command_id } : {}),
      };
    });
  }

  /** 紧邻 AppControl 提交，重新检查当前设置、认领与会话绑定。只观测旧回执或准备连接不计费。 */
  beginSubmission(batch: ClaimedReport, time: number): boolean {
    return inZbotTransaction(this.db, () => {
      const settings = this.settings();
      if (
        !settings.reportsEnabled ||
        !this.db
          .prepare(`SELECT 1 FROM zbot_reports r JOIN zbot_assistants a
        ON a.id=r.assistant_id AND a.source_server_id=r.target_source AND a.session_id=r.target_session
        WHERE r.id=? AND r.owner=? AND r.state='pending' AND r.lease_until>?`)
          .get(batch.id, batch.owner, time)
      )
        return false;
      if (this.db.prepare("SELECT 1 FROM zbot_automatic_turns WHERE id=?").get(batch.id))
        return true;
      const day = localUsageDay(time);
      const full = this.count(day) >= settings.dailyLimit;
      this.db
        .prepare("INSERT INTO zbot_automatic_turns VALUES(?,?,?,?,?)")
        .run(batch.id, day, time, batch.events[0]!.title, Number(full));
      if (full) {
        this.db.prepare("DELETE FROM zbot_reports WHERE id=?").run(batch.id);
        this.prune(time);
      }
      return !full;
    });
  }

  finish(
    report: ClaimedReport,
    outcome: "accepted" | "rejected" | "unknown",
    time: number,
    commandId?: string,
  ): void {
    inZbotTransaction(this.db, () => {
      const row = this.db
        .prepare("SELECT state FROM zbot_reports WHERE id=? AND owner=?")
        .get(report.id, report.owner);
      if (!row) return;
      if (outcome === "rejected")
        this.db.prepare("DELETE FROM zbot_automatic_turns WHERE id=?").run(report.id);
      if (row.state === "cancelled") {
        this.db.prepare("DELETE FROM zbot_reports WHERE id=?").run(report.id);
      } else if (outcome === "accepted") {
        this.db
          .prepare("UPDATE zbot_reports SET state='submitted',owner=NULL,lease_until=0 WHERE id=?")
          .run(report.id);
      } else {
        // 传输回执明确未接纳才轮换请求；未知或排队中保持原请求和原扣费日。
        const rejected = outcome === "rejected";
        this.db
          .prepare(
            "UPDATE zbot_reports SET owner=NULL,lease_until=0,due_at=?,attempt=attempt+?,command_id=? WHERE id=?",
          )
          .run(
            time + REPORT_WINDOW_MS,
            Number(rejected),
            rejected ? null : (commandId ?? report.commandId ?? null),
            report.id,
          );
      }
      this.prune(time);
    });
  }

  private prune(time: number): void {
    this.db
      .prepare("DELETE FROM zbot_reports WHERE state='cancelled' AND lease_until<=?")
      .run(time);
    this.db.exec(
      "DELETE FROM zbot_reports WHERE rowid IN (SELECT rowid FROM zbot_reports WHERE state='submitted' ORDER BY rowid DESC LIMIT -1 OFFSET 50)",
    );
    this.db
      .prepare(`DELETE FROM zbot_automatic_turns WHERE at<? AND NOT EXISTS
      (SELECT 1 FROM zbot_reports WHERE id=zbot_automatic_turns.id AND ${activeReports})`)
      .run(time - 8 * 86_400_000);
    this.db.exec(
      "DELETE FROM zbot_automatic_turns WHERE rowid IN (SELECT rowid FROM zbot_automatic_turns WHERE skipped=1 ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 200)",
    );
  }
}

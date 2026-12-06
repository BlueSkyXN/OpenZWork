import { zbotSettingsError } from "@zcode/shared";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ZbotRunLimits, ZbotUsage } from "@zcode/shared/extension-host";

const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const DEFAULT_LIMITS: ZbotRunLimits = { daily: 50, minutes: 15 };

function localDay(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/** 多个窗口、定时和汇报都经同一 SQLite 事务预占额度，接纳未知的请求保留原身份。 */
export class ZbotRunBudget {
  constructor(
    private readonly path: string,
    private readonly now = () => new Date(),
  ) {}

  private async transaction<T>(run: (db: DatabaseSync) => T): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const db = new sqlite.DatabaseSync(this.path);
    try {
      db.exec(`PRAGMA busy_timeout=5000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS limits(id INTEGER PRIMARY KEY CHECK(id=1), daily INTEGER NOT NULL, minutes INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS automated_turns(identity TEXT PRIMARY KEY, day TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, ts INTEGER NOT NULL, skipped INTEGER NOT NULL, schedule_id TEXT);
        CREATE INDEX IF NOT EXISTS automatic_day ON automated_turns(day, skipped);
        CREATE TABLE IF NOT EXISTS schedule_reservations(identity TEXT PRIMARY KEY, scheduled_at INTEGER NOT NULL, submitted INTEGER NOT NULL DEFAULT 0);
        CREATE TRIGGER IF NOT EXISTS cleanup_schedule_reservation AFTER DELETE ON automated_turns
          BEGIN DELETE FROM schedule_reservations WHERE identity=OLD.identity; END;
      `);
      const result = run(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  private limits(db: DatabaseSync): ZbotRunLimits {
    const row = db.prepare("SELECT daily, minutes FROM limits WHERE id=1").get();
    return row ? { daily: Number(row.daily), minutes: Number(row.minutes) } : { ...DEFAULT_LIMITS };
  }

  update(limits: ZbotRunLimits) {
    if (
      !Number.isSafeInteger(limits.daily) ||
      limits.daily < 1 ||
      !Number.isInteger(limits.minutes) ||
      limits.minutes < 1 ||
      limits.minutes > 200
    )
      throw zbotSettingsError("limits", "每日轮次应为正整数，最短间隔应为 1 至 200 分钟。");
    return this.transaction((db) => {
      db.prepare(
        "INSERT INTO limits VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET daily=excluded.daily, minutes=excluded.minutes",
      ).run(limits.daily, limits.minutes);
    });
  }

  snapshot(): Promise<ZbotUsage> {
    const day = localDay(this.now());
    return this.transaction((db) => ({
      ...this.limits(db),
      day,
      count: Number(
        db.prepare("SELECT count(*) AS n FROM automated_turns WHERE day=? AND skipped=0").get(day)!
          .n,
      ),
      skipped: db
        .prepare(
          "SELECT kind,label,ts FROM automated_turns WHERE day=? AND skipped<>0 ORDER BY ts DESC, rowid DESC LIMIT 30",
        )
        .all(day)
        .map((row) => ({ kind: String(row.kind), label: String(row.label), at: Number(row.ts) })),
    }));
  }

  reserve(
    identity: string,
    kind: "schedule" | "handoff" | "report",
    label: string,
    scheduleId?: string,
    scheduledAt?: number,
  ): Promise<"reserved" | "limit" | "interval"> {
    const time = this.now();
    const day = localDay(time);
    return this.transaction((db) => {
      const existing = db
        .prepare("SELECT skipped FROM automated_turns WHERE identity=?")
        .get(identity);
      if (existing)
        return existing.skipped === 0 ? "reserved" : existing.skipped === 1 ? "limit" : "interval";
      const count = Number(
        db.prepare("SELECT count(*) AS n FROM automated_turns WHERE day=? AND skipped=0").get(day)!
          .n,
      );
      const limits = this.limits(db);
      const prior = scheduleId
        ? db
            .prepare(
              `SELECT t.ts,t.identity,r.scheduled_at FROM automated_turns t
               LEFT JOIN schedule_reservations r ON r.identity=t.identity
               WHERE t.schedule_id=? AND t.skipped=0 ORDER BY t.ts DESC,t.rowid DESC LIMIT 1`,
            )
            .get(scheduleId)
        : null;
      const slot = scheduledAt ?? time.getTime();
      // 旧记录也有调度器生成的 planId:scheduledAt；轮询抖动不应吞掉下一周期。
      const prefix = "schedule/" + scheduleId + ":";
      const previousId = String(prior?.identity ?? "");
      const legacySlot = previousId.startsWith(prefix)
        ? Number(previousId.slice(prefix.length))
        : 0;
      const previousSlot = Number(
        prior?.scheduled_at ??
          (Number.isSafeInteger(legacySlot) && legacySlot > 0 ? legacySlot : prior?.ts),
      );
      const tooSoon = !!prior && slot - previousSlot < limits.minutes * 60_000;
      const skipped = count >= limits.daily ? 1 : tooSoon ? 2 : 0;
      db.prepare("INSERT INTO automated_turns VALUES(?,?,?,?,?,?,?)").run(
        identity,
        day,
        kind,
        label.slice(0, 180),
        time.getTime(),
        skipped,
        scheduleId ?? null,
      );
      if (!skipped && scheduleId) {
        db.prepare("INSERT INTO schedule_reservations(identity,scheduled_at) VALUES(?,?)").run(
          identity,
          slot,
        );
      }
      db.prepare("DELETE FROM automated_turns WHERE ts < ?").run(time.getTime() - 8 * 86400000);
      if (skipped)
        db.exec(
          "DELETE FROM automated_turns WHERE rowid IN (SELECT rowid FROM automated_turns WHERE skipped<>0 ORDER BY ts DESC, rowid DESC LIMIT -1 OFFSET 200)",
        );
      return skipped === 0 ? "reserved" : skipped === 1 ? "limit" : "interval";
    });
  }

  markScheduleSubmitted(identity: string) {
    return this.transaction((db) => {
      if (!db.prepare("SELECT 1 FROM automated_turns WHERE identity=? AND skipped=0").get(identity))
        throw new Error("本次定时预占已释放，请重新认领。");
      db.prepare("UPDATE schedule_reservations SET submitted=1 WHERE identity=?").run(identity);
    });
  }

  releaseUnsubmittedSchedule(identity: string) {
    // 已尝试发送或属于旧版的未知预占，后续准备失败也不能释放。
    return this.transaction((db) => {
      db.prepare(`DELETE FROM automated_turns WHERE identity=? AND EXISTS
        (SELECT 1 FROM schedule_reservations WHERE identity=automated_turns.identity AND submitted=0)`).run(
        identity,
      );
    });
  }

  /** 仅在目标明确拒绝、未产生一轮模型执行时退回；断线和不确定的接纳保留预占。 */
  release(identity: string) {
    return this.transaction((db) => {
      db.prepare("DELETE FROM automated_turns WHERE identity=? AND skipped=0").run(identity);
    });
  }
}

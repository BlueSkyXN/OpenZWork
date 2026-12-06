import { zbotSettingsError } from "@zcode/shared";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ModelSelection } from "@zcode/shared";

export interface CompanionRow {
  id: string;
  session: string;
  workspace: string;
  name: string;
  config: string;
  revision: string;
  state: "creating" | "active" | "paused" | "removing" | "removed";
}

export function zbotRosterRecords(db: DatabaseSync) {
  function transaction<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const enabled = () =>
    db.prepare("SELECT enabled FROM zbot_experiment WHERE id=1").get()?.enabled === 1;
  const row = (id: string) =>
    db.prepare("SELECT * FROM zbot_companions WHERE id=?").get(id) as unknown as
      | CompanionRow
      | undefined;
  function assertCapacity() {
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM zbot_companions WHERE state<>'removed'")
      .get();
    if (Number(count?.n) >= 10) throw zbotSettingsError("capacity", "最多可创建 10 个小 bot。");
  }
  function refreshPlans() {
    db.exec(`
      UPDATE zbot_plan_owners SET resume=1 WHERE bot IN
      (SELECT id FROM zbot_companions WHERE state='paused' OR (SELECT enabled FROM zbot_experiment)=0)
      AND plan IN (SELECT automation_id FROM automations WHERE enabled=1 AND lifecycle_status='active');
      UPDATE automations SET enabled=0,lifecycle_status='paused' WHERE enabled=1 AND automation_id IN(SELECT plan FROM zbot_plan_owners WHERE resume=1);
      UPDATE automations SET enabled=1,lifecycle_status='active' WHERE lifecycle_status='paused' AND automation_id IN
      (SELECT p.plan FROM zbot_plan_owners p JOIN zbot_companions b ON b.id=p.bot WHERE p.resume=1 AND b.state='active' AND (SELECT enabled FROM zbot_experiment)=1);
      UPDATE zbot_plan_owners SET resume=0 WHERE plan IN(SELECT automation_id FROM automations WHERE enabled=1);
    `);
  }
  return {
    enabled,
    assertCapacity,
    row,
    session(id: string) {
      return db.prepare("SELECT * FROM zbot_companions WHERE session=?").get(id) as unknown as
        | CompanionRow
        | undefined;
    },
    sessionIds() {
      return new Set(
        db
          .prepare("SELECT session FROM zbot_companions")
          .all()
          .map((r) => String(r.session)),
      );
    },
    list() {
      return db
        .prepare("SELECT * FROM zbot_companions WHERE state<>'removed' ORDER BY rowid")
        .all() as unknown as CompanionRow[];
    },
    setEnabled(value: boolean) {
      transaction(() => {
        db.prepare("UPDATE zbot_experiment SET enabled=?").run(value ? 1 : 0);
        refreshPlans();
      });
    },
    reserve(bot: Omit<CompanionRow, "state" | "revision">) {
      return transaction(() => {
        if (!enabled()) throw zbotSettingsError("enable", "请先启用小 bot。");
        const existing = row(bot.id);
        if (existing) return existing;
        assertCapacity();
        db.prepare("INSERT INTO zbot_companions VALUES(?,?,?,?,?,'creating',?)").run(
          bot.id,
          bot.session,
          bot.workspace,
          bot.name,
          bot.config,
          randomUUID(),
        );
        return row(bot.id)!;
      });
    },
    finish(id: string) {
      db.prepare(
        "UPDATE zbot_companions SET state='active',revision=? WHERE id=? AND state='creating'",
      ).run(randomUUID(), id);
    },
    edit(
      id: string,
      revision: string,
      name: string,
      config: string,
      schedule?: { mode: string; model: ModelSelection | undefined; bindings: string[] },
    ) {
      transaction(() => {
        if (
          !db
            .prepare(
              "UPDATE zbot_companions SET name=?,config=?,revision=? WHERE id=? AND revision=? AND state IN ('active','paused')",
            )
            .run(name, config, randomUUID(), id, revision).changes
        )
          throw zbotSettingsError("changed", "小 bot 已变化，请重新选择。");
        if (schedule)
          db.prepare(`UPDATE automations SET mode=?,model_selection=?,additional_directories=?
          WHERE automation_id IN (SELECT plan FROM zbot_plan_owners WHERE bot=?)`).run(
            schedule.mode,
            JSON.stringify(schedule.model ?? null),
            JSON.stringify(schedule.bindings),
            id,
          );
      });
    },
    lifecycle(id: string, revision: string, action: "pause" | "resume" | "remove") {
      transaction(() => {
        const current = row(id);
        if (
          !current ||
          current.revision !== revision ||
          !["active", "paused", "creating"].includes(current.state)
        )
          throw zbotSettingsError("changed", "小 bot 已变化，请重新选择。");
        if (action === "remove") {
          db.prepare("UPDATE zbot_plan_owners SET bot=NULL,resume=0 WHERE bot=?").run(id);
          db.prepare(
            "UPDATE automations SET enabled=0,lifecycle_status=CASE WHEN lifecycle_status='active' THEN 'paused' ELSE lifecycle_status END WHERE automation_id IN (SELECT plan FROM zbot_plan_owners WHERE bot IS NULL AND session=?)",
          ).run(current.session);
        }
        const next = action === "remove" ? "removing" : action === "pause" ? "paused" : "active";
        db.prepare("UPDATE zbot_companions SET state=?,revision=? WHERE id=?").run(
          next,
          randomUUID(),
          id,
        );
        refreshPlans();
      });
    },
    archived(id: string) {
      db.prepare(
        "UPDATE zbot_companions SET state='removed',config='' WHERE id=? AND state='removing'",
      ).run(id);
    },
    plans() {
      return db
        .prepare(`SELECT p.plan AS id,p.bot AS ownerId,p.original_bot AS originalBot,p.original_session AS originalSession,p.session,
      b.name AS ownerName, original.name AS originalName, a.title,a.enabled,a.lifecycle_status AS status,a.next_run_at AS next,a.cron_expr AS frequency,a.schedule_rule AS scheduleRule,a.recurring,a.max_runs AS maxRuns
      FROM zbot_plan_owners p JOIN automations a ON a.automation_id=p.plan
      LEFT JOIN zbot_companions b ON b.id=p.bot LEFT JOIN zbot_companions original ON original.id=p.original_bot ORDER BY a.created_at DESC`)
        .all() as unknown as {
        id: string;
        ownerId: string | null;
        originalBot: string;
        originalSession: string;
        session: string;
        title: string;
        enabled: number;
        status: string;
        next: number | null;
        frequency: string;
        scheduleRule: string | null;
        recurring: number;
        maxRuns: number | null;
        ownerName: string | null;
        originalName: string | null;
      }[];
    },
    reassign(
      plan: string,
      to: {
        id: string;
        session: string;
        workspace: string;
        project: string | null;
        bindings: string[];
        mode?: string;
        model?: ModelSelection;
      },
    ) {
      transaction(() => {
        if (to.id !== "core" && (!enabled() || row(to.id)?.state !== "active"))
          throw zbotSettingsError("chooseBot", "请选择已启用的小 bot。");
        const current = db.prepare("SELECT bot FROM zbot_plan_owners WHERE plan=?").get(plan);
        if (!current || current.bot !== null)
          throw zbotSettingsError("unassigned", "请选择未归属的定时计划。");
        if (db.prepare("SELECT running FROM automations WHERE automation_id=?").get(plan)?.running)
          throw zbotSettingsError("busy", "请等待上一次运行结束后再重新归属。");
        db.prepare("UPDATE zbot_plan_owners SET bot=?,session=?,resume=0 WHERE plan=?").run(
          to.id,
          to.session,
          plan,
        );
        // 与创建计划相同，JSON null 表示跟随工作区模型；SQL NULL 是无效配置。
        db.prepare(
          `UPDATE automations SET target_task_id=?,workspace_path=?,workspace_key=?,workspace_identity=NULL,project_id=?,additional_directories=?,bot_delivery_target=NULL,mode=?,model_selection=? WHERE automation_id=?`,
        ).run(
          to.session,
          to.workspace,
          to.workspace,
          to.project,
          JSON.stringify(to.bindings),
          to.mode ?? null,
          JSON.stringify(to.model ?? null),
          plan,
        );
      });
    },
    recentRuns() {
      return db
        .prepare(`SELECT r.run_id AS id,r.automation_id AS plan,o.bot,o.name,o.session,r.outcome,r.dispatch_status AS status,r.updated_at AS at
      FROM automation_runs r JOIN zbot_run_owners o ON o.run=r.run_id ORDER BY r.updated_at DESC,r.run_id DESC LIMIT 100`)
        .all() as unknown as {
        id: string;
        plan: string;
        bot: string;
        name: string;
        session: string;
        outcome: string | null;
        status: string;
        at: number;
      }[];
    },
  };
}

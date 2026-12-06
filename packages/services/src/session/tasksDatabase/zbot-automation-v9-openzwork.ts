import type { DatabaseSync } from "node:sqlite";
import { zcodeAutomationScheduleRuleSchema } from "@zcode/shared";
import { computeAutomationNextRunAt } from "../automationCron.js";

export const ZBOT_CLAIM_SCHEMA = `
  ALTER TABLE automations ADD COLUMN manual_claim_run_id TEXT;
  UPDATE automations AS a SET manual_claim_run_id=(
    SELECT min(r.run_id) FROM automation_runs r
    WHERE r.automation_id=a.automation_id AND r.workspace_key=a.workspace_key AND r.trigger='manual'
      AND r.dispatch_status IN ('claimed','dispatched') AND (r.outcome IS NULL OR r.outcome='running')
    HAVING count(*)=1
  ) WHERE running=1 AND dispatch_status<>'claimed';
  UPDATE automations SET model_selection='null' WHERE model_selection IS NULL AND automation_id IN
    (SELECT plan FROM zbot_plan_owners WHERE session<>original_session);
`;

/** 旧版在暂停后结算跳过时可能清空周期时间。保留一次性、终态和已有有效日程。 */
export function migrateZbotClaims(db: DatabaseSync) {
  db.exec(ZBOT_CLAIM_SCHEMA);
  const rows = db
    .prepare(`SELECT automation_id,cron_expr,schedule_rule FROM automations a
    WHERE next_run_at IS NULL AND lifecycle_status IN ('active','paused') AND (recurring=1 OR max_runs>1)
      AND EXISTS (SELECT 1 FROM automation_runs r WHERE r.automation_id=a.automation_id AND r.trigger='schedule' AND r.dispatch_status='skipped'
        AND (EXISTS (SELECT 1 FROM zbot_plan_owners p WHERE p.plan=a.automation_id)
          OR r.error IN ('助理会话归属尚未确认，请在桌面重新打开 Zbot。','Zbot 已停用或会话写授权已撤销，请在桌面启用并授权。','今日自动运行已达上限。','距上次运行不足设定的最短间隔。')))`)
    .all();
  const update = db.prepare("UPDATE automations SET next_run_at=? WHERE automation_id=?");
  for (const row of rows) {
    let next: number | null;
    try {
      const rule = row.schedule_rule
        ? zcodeAutomationScheduleRuleSchema.parse(JSON.parse(String(row.schedule_rule)))
        : undefined;
      next = computeAutomationNextRunAt({ cronExpr: String(row.cron_expr), scheduleRule: rule });
    } catch {
      // 历史上已不可解析的日程留给其原编辑入口，避免挡住其他计划升级。
      continue;
    }
    if (next !== null) update.run(next, String(row.automation_id));
  }
}

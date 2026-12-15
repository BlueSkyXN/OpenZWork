// OW-P073：改期会改变 next_run_at，暂停会改变 enabled。只有旧库仍明确认领原槽位时才能补回持锁 ID。
export const AUTOMATION_SCHEDULED_CLAIM_SQL = `
  ALTER TABLE automations ADD COLUMN last_scheduled_run_id TEXT;
  ALTER TABLE automations ADD COLUMN schedule_generation INTEGER NOT NULL DEFAULT 0;
  UPDATE automations AS a SET last_scheduled_run_id = (
    SELECT r.run_id FROM automation_runs r
    WHERE r.run_id = a.automation_id || ':' || COALESCE(a.next_run_at, a.retry_at)
      AND r.automation_id = a.automation_id AND r.workspace_key = a.workspace_key
      AND r.trigger = 'schedule' AND r.dispatch_status = 'claimed'
  ) WHERE a.running = 1 AND a.manual_claim_run_id IS NULL AND a.dispatch_status = 'claimed'
    AND NOT EXISTS (
      SELECT 1 FROM automation_runs m WHERE m.automation_id = a.automation_id
        AND m.trigger = 'manual' AND m.dispatch_status IN ('claimed', 'dispatched')
        AND (m.outcome IS NULL OR m.outcome = 'running')
    );
`;

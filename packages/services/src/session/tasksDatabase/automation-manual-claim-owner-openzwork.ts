// OW-P064：手动认领记录持有锁的运行 ID，迟到的回执和心跳只能结算自己的认领。
// 升级时只有一条在途手动运行的计划补回持有者；无法判定的计划等认领超时后回收。
export const AUTOMATION_MANUAL_CLAIM_OWNER_SQL = `
  ALTER TABLE automations ADD COLUMN manual_claim_run_id TEXT;
  UPDATE automations AS a SET manual_claim_run_id = (
    SELECT min(r.run_id) FROM automation_runs r
    WHERE r.automation_id = a.automation_id AND r.workspace_key = a.workspace_key
      AND r.trigger = 'manual' AND r.dispatch_status IN ('claimed', 'dispatched')
      AND (r.outcome IS NULL OR r.outcome = 'running')
    HAVING count(*) = 1
  ) WHERE running = 1 AND dispatch_status <> 'claimed';
`;

/** 归属、暂停来源与每次运行的身份分别保存。计划和运行仍由原自动化服务写入。 */
export const ZBOT_COMPANIONS_SCHEMA = `
CREATE TABLE zbot_experiment (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);
INSERT INTO zbot_experiment VALUES(1,0);
CREATE TABLE zbot_companions (
  id TEXT PRIMARY KEY, session TEXT UNIQUE NOT NULL, workspace TEXT NOT NULL, name TEXT NOT NULL,
  config TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('creating','active','paused','removing','removed')),
  revision TEXT NOT NULL
);
CREATE TABLE zbot_plan_owners (
  plan TEXT PRIMARY KEY, bot TEXT, session TEXT NOT NULL, original_bot TEXT NOT NULL,
  original_session TEXT NOT NULL, resume INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE zbot_run_owners (run TEXT PRIMARY KEY, bot TEXT NOT NULL, session TEXT NOT NULL, name TEXT NOT NULL);
CREATE TRIGGER zbot_plan_created AFTER INSERT ON automations
WHEN EXISTS (SELECT 1 FROM zbot_companions WHERE session=NEW.target_task_id AND workspace=NEW.workspace_path)
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM zbot_companions,zbot_experiment WHERE session=NEW.target_task_id AND state='active' AND enabled=1)
    THEN RAISE(ABORT,'Zbot 已暂停，请在桌面恢复小 bot。') END;
  INSERT INTO zbot_plan_owners(plan,bot,session,original_bot,original_session)
    SELECT NEW.automation_id,id,session,id,session FROM zbot_companions WHERE session=NEW.target_task_id;
END;
CREATE TRIGGER zbot_plan_enable_guard BEFORE UPDATE OF enabled ON automations
WHEN NEW.enabled=1 AND EXISTS (SELECT 1 FROM zbot_plan_owners p WHERE p.plan=NEW.automation_id
  AND (p.bot IS NULL OR (p.bot<>'core' AND NOT EXISTS
  (SELECT 1 FROM zbot_companions b,zbot_experiment e WHERE b.id=p.bot AND b.state='active' AND e.enabled=1))))
BEGIN SELECT RAISE(ABORT,'请在桌面为定时计划选择已启用的承接者。'); END;
CREATE TRIGGER zbot_run_created AFTER INSERT ON automation_runs
BEGIN
  INSERT OR IGNORE INTO zbot_run_owners(run,bot,session,name)
    SELECT NEW.run_id,p.bot,p.session,COALESCE(b.name,'Zbot') FROM zbot_plan_owners p
    LEFT JOIN zbot_companions b ON b.id=p.bot WHERE p.plan=NEW.automation_id AND p.bot IS NOT NULL;
END;
CREATE TRIGGER zbot_plan_removed AFTER DELETE ON automations BEGIN DELETE FROM zbot_plan_owners WHERE plan=OLD.automation_id; END;
CREATE TRIGGER zbot_run_removed AFTER DELETE ON automation_runs BEGIN DELETE FROM zbot_run_owners WHERE run=OLD.run_id; END;
`;

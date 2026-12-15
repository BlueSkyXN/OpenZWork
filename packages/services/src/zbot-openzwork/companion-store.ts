import type { ZbotCompanionCreate } from "#src/zbot-openzwork/companion-contract.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { resolveWorkspaceKey } from "@zcode/shared";
import { inZbotTransaction } from "#src/zbot-openzwork/automatic-store.js";
import { DEFAULT_ZBOT_MODEL_SETTINGS, type ZbotSessionRef } from "#src/zbot-openzwork/contract.js";

export const COMPANION_SQL = `ALTER TABLE zbot_assistants ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'ready';
  ALTER TABLE zbot_assistants ADD COLUMN create_fingerprint TEXT;
  ALTER TABLE zbot_assistants ADD COLUMN reserved_session_id TEXT;
  ALTER TABLE zbot_assistants ADD COLUMN additional_dirs TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE zbot_assistants ADD COLUMN remove_workspace INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE zbot_assistants ADD COLUMN retired_at INTEGER;
  CREATE INDEX zbot_assistant_session ON zbot_assistants(source_server_id,session_id);`;
type State = "creating" | "ready" | "removing" | "removed";
export interface CompanionRecord {
  id: string;
  name: string;
  role: string;
  workspacePath: string;
  state: State;
  host: string;
  sessionId: string | null;
  reservedSession: string;
  projectId: string | null;
  dirs: string;
  models: string;
  fingerprint: string;
  removeWorkspace: number;
  retiredAt: number | null;
}
const fields = `id,profile_name AS name,profile_role AS role,workspace_path AS workspacePath,lifecycle AS state,
 source_server_id AS host, session_id AS sessionId,reserved_session_id AS reservedSession,project_id AS projectId,
 additional_dirs AS dirs,model_settings AS models,create_fingerprint AS fingerprint,remove_workspace AS removeWorkspace,retired_at AS retiredAt`;

export class ZbotCompanionStore {
  constructor(private readonly db: DatabaseSync) {}
  get(id: string): CompanionRecord | undefined {
    return this.db
      .prepare(`SELECT ${fields} FROM zbot_assistants WHERE id=? AND kind='companion'`)
      .get(id) as unknown as CompanionRecord | undefined;
  }
  list(): CompanionRecord[] {
    return this.db
      .prepare(
        `SELECT ${fields} FROM zbot_assistants WHERE kind='companion' AND lifecycle<>'removed' ORDER BY created_at,id`,
      )
      .all() as unknown as CompanionRecord[];
  }
  reserve(
    id: string,
    input: ZbotCompanionCreate,
    workspace: string,
    host: string,
    fingerprint: string,
    time: number,
  ) {
    return inZbotTransaction(this.db, () => {
      const row = this.get(id);
      if (row) {
        if (row.fingerprint !== fingerprint || row.state === "removing" || row.state === "removed")
          throw new Error("zbot.companion.changed");
        return row;
      }
      if (this.list().length >= 10) throw new Error("zbot.companion.limit");
      this.db
        .prepare(`INSERT INTO zbot_assistants(id,kind,name,workspace_path,source_server_id,profile_name,profile_role,
        model_settings,created_at,updated_at,lifecycle,create_fingerprint,reserved_session_id,additional_dirs)
        VALUES(?,'companion',?,?,?,?,?,?,?,?, 'creating',?,?,?)`)
        .run(
          id,
          input.name,
          workspace,
          host,
          input.name,
          input.role,
          JSON.stringify({ ...DEFAULT_ZBOT_MODEL_SETTINGS, chat: input.chat }),
          time,
          time,
          fingerprint,
          "sess_" + randomUUID(),
          JSON.stringify(input.directories),
        );
      return this.get(id)!;
    });
  }
  project(id: string, projectId: string): void {
    this.db
      .prepare(
        "UPDATE zbot_assistants SET project_id=? WHERE id=? AND kind='companion' AND lifecycle='creating'",
      )
      .run(projectId, id);
  }
  activate(id: string, session: ZbotSessionRef, time: number): void {
    const result = this.db
      .prepare(`UPDATE zbot_assistants SET lifecycle='ready',source_server_id=?,session_id=?,session_workspace_path=?,
      session_workspace_identity=?,updated_at=? WHERE id=? AND kind='companion' AND lifecycle='creating'`)
      .run(
        session.sourceServerId,
        session.sessionId,
        session.workspacePath,
        session.workspaceIdentity ?? null,
        time,
        id,
      );
    if (result.changes !== 1) throw new Error("zbot.companion.changed");
  }
  retiring(id: string, remove: boolean, time: number) {
    this.db
      .prepare(`UPDATE zbot_assistants SET lifecycle='removing',remove_workspace=?,retired_at=?,updated_at=?
      WHERE id=? AND kind='companion' AND lifecycle IN ('ready','creating')`)
      .run(Number(remove), time, time, id);
    if (!remove)
      this.db
        .prepare(
          "UPDATE zbot_assistants SET remove_workspace=0 WHERE id=? AND lifecycle='removing'",
        )
        .run(id);
  }
  removed(id: string, time: number) {
    this.db
      .prepare(`UPDATE zbot_assistants SET lifecycle='removed',updated_at=?,retired_at=?,name='',profile_name='',profile_role='',profile_memory='',model_settings=NULL,
      additional_dirs='[]' WHERE id=? AND kind='companion' AND lifecycle='removing'`)
      .run(time, time, id);
  }
  /** 创建已预留、移除未完成的会话仍属于小 bot，不能借生命周期切换获得核心权限。 */
  ownsSession(
    source: string,
    root: { sessionId: string; workspacePath: string; workspaceIdentity?: string },
  ): boolean {
    const row = this.db
      .prepare(`SELECT session_workspace_identity AS workspaceIdentity,
      COALESCE(session_workspace_path,workspace_path) AS workspacePath
      FROM zbot_assistants WHERE kind='companion' AND source_server_id=?
      AND (session_id=? OR (session_id IS NULL AND reserved_session_id=?)) AND lifecycle<>'removed'`)
      .get(source, root.sessionId, root.sessionId) as
      | { workspaceIdentity?: string; workspacePath: string }
      | undefined;
    return !!row && resolveWorkspaceKey(row) === resolveWorkspaceKey(root);
  }
  blocksClaim(
    source: string,
    target: { targetTaskId?: string; workspacePath: string; workspaceIdentity?: string },
    claimedAt: number,
  ): boolean {
    if (!target.targetTaskId) return false;
    const row = this.db
      .prepare(`SELECT session_workspace_identity AS workspaceIdentity,workspace_path AS workspacePath,lifecycle AS state,retired_at AS retiredAt
      FROM zbot_assistants WHERE kind='companion' AND source_server_id=? AND (session_id=? OR reserved_session_id=?) AND lifecycle IN ('removing','removed')`)
      .get(source, target.targetTaskId, target.targetTaskId) as
      | { workspaceIdentity?: string; workspacePath: string; state: string; retiredAt: number }
      | undefined;
    return (
      !!row &&
      resolveWorkspaceKey(row) === resolveWorkspaceKey(target) &&
      (row.state === "removing" || claimedAt <= row.retiredAt)
    );
  }
}

import type { DatabaseSync } from "node:sqlite";
import { inZbotTransaction } from "#src/zbot-openzwork/automatic-store.js";
import type { ZbotGrantKind } from "#src/zbot-openzwork/contract.js";

export const GRANT_SQL = `CREATE TABLE zbot_dispatch_grants (
  id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, source_host TEXT NOT NULL,
  source_key TEXT NOT NULL, source_session TEXT NOT NULL, target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL, expires_at INTEGER, signature TEXT NOT NULL,
  UNIQUE(assistant_id, source_host, source_key, source_session, target_kind, target_id)
);`;

export interface SignedZbotGrant {
  id: string;
  assistantId: string;
  sourceHost: string;
  sourceKey: string;
  sourceSession: string;
  targetKind: ZbotGrantKind;
  targetId: string;
  expiresAt: number | null;
  signature: string;
}
const fields = `id, assistant_id AS assistantId, source_host AS sourceHost, source_key AS sourceKey,
  source_session AS sourceSession, target_kind AS targetKind, target_id AS targetId,
  expires_at AS expiresAt, signature`;

export class ZbotGrantStore {
  constructor(private readonly db: DatabaseSync) {}
  list(assistantId: string, sourceSession: string): SignedZbotGrant[] {
    return this.db
      .prepare(
        `SELECT ${fields} FROM zbot_dispatch_grants WHERE assistant_id=? AND source_session=? ORDER BY rowid`,
      )
      .all(assistantId, sourceSession) as unknown as SignedZbotGrant[];
  }
  get(id: string): SignedZbotGrant | undefined {
    return this.db
      .prepare(`SELECT ${fields} FROM zbot_dispatch_grants WHERE id=?`)
      .get(id) as unknown as SignedZbotGrant | undefined;
  }
  add(grant: SignedZbotGrant, replace?: SignedZbotGrant): void {
    inZbotTransaction(this.db, () => {
      if (replace) {
        if (JSON.stringify(this.get(replace.id)) !== JSON.stringify(replace))
          throw new Error("zbot.grant.changed");
        this.remove(replace.id);
      }
      this.db
        .prepare(`INSERT INTO zbot_dispatch_grants
      (id, assistant_id, source_host, source_key, source_session, target_kind, target_id, expires_at, signature)
      VALUES(@id,@assistantId,@sourceHost,@sourceKey,@sourceSession,@targetKind,@targetId,@expiresAt,@signature)`)
        .run({ ...grant });
    });
  }
  remove(id: string): void {
    this.db.prepare("DELETE FROM zbot_dispatch_grants WHERE id=?").run(id);
  }
}

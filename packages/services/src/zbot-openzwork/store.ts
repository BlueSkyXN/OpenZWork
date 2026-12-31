import { createHash } from "node:crypto";
import { GRANT_SQL, ZbotGrantStore } from "#src/zbot-openzwork/grant-store.js";
import { COMPANION_SQL, ZbotCompanionStore } from "#src/zbot-openzwork/companion-store.js";
import { DISCUSSION_SQL, ZbotDiscussionStore } from "./discussion-store.js";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { sqliteMigrations } from "@zcode/shared/sqlite-migrations";
import { resolveWorkspaceKey, type ModelSelection } from "@zcode/shared";
import type {
  ZbotAttention,
  ZbotDelegation,
  ZbotDelegationStatus,
  ZbotModelSettings,
  ZbotSessionRef,
} from "#src/zbot-openzwork/contract.js";
import { parseStoredModelSettings, parseStoredSelection } from "#src/zbot-openzwork/models.js";
import {
  AUTOMATIC_SQL,
  type CompletionReply,
  completionReply,
  inZbotTransaction,
  ZbotAutomaticStore,
} from "#src/zbot-openzwork/automatic-store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

/** 已结束的委托保留条数；未结束的全部保留。 */
export const SETTLED_DELEGATION_LIMIT = 200;
/** 委托预览和请教答复的 UTF-16 码元上限。 */
export const PREVIEW_LIMIT = 4000;

/** 截点拆开代理对时退一位，避免工作台落库时出现替换字符、请教汇总中留下孤立的高代理项。 */
export function clipReplyPreview(text: string): string {
  return text.slice(0, PREVIEW_LIMIT).replace(/[\uD800-\uDBFF]$/u, "");
}

const DETACH_REPORTS_SQL =
  "ALTER TABLE zbot_delegations ADD COLUMN report_detached INTEGER NOT NULL DEFAULT 0;";

const CORE_SQL = `
CREATE TABLE zbot_assistants (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('core', 'companion')),
  name TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  project_id TEXT,
  source_server_id TEXT,
  session_workspace_path TEXT,
  session_workspace_identity TEXT,
  session_id TEXT,
  profile_name TEXT NOT NULL DEFAULT '',
  profile_role TEXT NOT NULL DEFAULT '',
  profile_memory TEXT NOT NULL DEFAULT '',
  profile_revision INTEGER NOT NULL DEFAULT 0,
  model_settings TEXT,
  chat_model_applied TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE zbot_delegations (
  id TEXT PRIMARY KEY,
  assistant_id TEXT NOT NULL,
  source_server_id TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  workspace_identity TEXT,
  session_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'send')),
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  attention_kind TEXT,
  attention_message TEXT,
  revision_of TEXT,
  preview TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE (source_server_id, session_id, command_id)
);
CREATE INDEX zbot_delegations_settled ON zbot_delegations (settled_at);
`;

/** 名册里的资料列。小 bot 的名字同时保存在 name 与 profile_name；岗位和补充记忆列来自旧版资料表，soul 改存 SOUL.md 后不再写入。 */
interface ZbotProfile {
  name: string;
  role: string;
  memory: string;
  revision: number;
}

export interface ZbotAssistantRow {
  id: string;
  kind: "core" | "companion";
  name: string;
  workspacePath: string;
  projectId?: string;
  session?: ZbotSessionRef;
  profile: ZbotProfile;
  models: ZbotModelSettings;
  /** 最近一次交给当前会话的对话模型；没有会话或尚未交出时为 undefined。 */
  chatApplied?: ModelSelection;
}

export interface NewDelegation {
  assistantId: string;
  /** 跨异步提交时固定原收件人。null 表示提交时未绑定会话。 */
  reportTo?: ZbotSessionRef | null;
  target: ZbotSessionRef;
  commandId: string;
  kind: "create" | "send";
  title: string;
  revisionOf?: string;
  createdAt: number;
}

export interface DelegationPatch {
  status?: ZbotDelegationStatus;
  attention?: ZbotAttention | null;
  title?: string;
  preview?: string;
  /** 后台按批观察时只保留有界的工作台预览和回流节选。 */
  completion?: CompletionReply;
  /** 仅用于本次跟进，不改写委托状态或回复预览。 */
  cancelledBeforeStart?: boolean;
  settledAt?: number;
}

export interface TrackedDelegation extends ZbotDelegation {
  observedEpoch: string | null;
  observedRevision: number | null;
}

export interface ObservationUpdate {
  id: string;
  patch: DelegationPatch;
  version: ObservationVersion;
}

interface ObservationVersion {
  previousEpoch: string | null;
  epoch: string;
  revision: number;
}

/** 同一目标来源、会话和命令只对应一条委托。 */
export function delegationId(target: ZbotSessionRef, commandId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([target.sourceServerId, target.sessionId, commandId]))
    .digest("hex")
    .slice(0, 32);
}

type Row = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

function toAssistant(row: Row): ZbotAssistantRow {
  const sessionId = text(row.session_id);
  const sourceServerId = text(row.source_server_id);
  const sessionWorkspace = text(row.session_workspace_path);
  const identity = text(row.session_workspace_identity);
  return {
    id: String(row.id),
    kind: row.kind === "companion" ? "companion" : "core",
    name: String(row.name),
    workspacePath: String(row.workspace_path),
    profile: {
      name: String(row.profile_name ?? ""),
      role: String(row.profile_role ?? ""),
      memory: String(row.profile_memory ?? ""),
      revision: Number(row.profile_revision ?? 0),
    },
    models: parseStoredModelSettings(row.model_settings),
    ...(parseStoredSelection(row.chat_model_applied)
      ? { chatApplied: parseStoredSelection(row.chat_model_applied)! }
      : {}),
    ...(text(row.project_id) ? { projectId: String(row.project_id) } : {}),
    ...(sessionId && sourceServerId && sessionWorkspace
      ? {
          session: {
            sourceServerId,
            workspacePath: sessionWorkspace,
            ...(identity ? { workspaceIdentity: identity } : {}),
            sessionId,
          },
        }
      : {}),
  };
}

function toDelegation(row: Row): ZbotDelegation {
  const identity = text(row.workspace_identity);
  const attentionKind = row.attention_kind;
  const message = text(row.attention_message);
  return {
    id: String(row.id),
    assistantId: String(row.assistant_id),
    target: {
      sourceServerId: String(row.source_server_id),
      workspacePath: String(row.workspace_path),
      ...(identity ? { workspaceIdentity: identity } : {}),
      sessionId: String(row.session_id),
    },
    title: String(row.title ?? ""),
    commandId: String(row.command_id),
    kind: row.kind === "create" ? "create" : "send",
    status: String(row.status) as ZbotDelegationStatus,
    ...(attentionKind === "approval" || attentionKind === "question"
      ? { attention: { kind: attentionKind, ...(message ? { message } : {}) } }
      : {}),
    ...(text(row.revision_of) ? { revisionOf: String(row.revision_of) } : {}),
    createdAt: Number(row.created_at),
    ...(row.settled_at != null ? { settledAt: Number(row.settled_at) } : {}),
    ...(text(row.preview) ? { preview: String(row.preview) } : {}),
  };
}

/** zbot.sqlite 的唯一写入方。所有方法同步执行，调用方按 Host 单进程串行使用。 */
export class ZbotStore {
  readonly automatic: ZbotAutomaticStore;
  readonly grants: ZbotGrantStore;
  readonly companions: ZbotCompanionStore;
  readonly discussions: ZbotDiscussionStore;
  private constructor(private readonly db: DatabaseSyncType) {
    this.automatic = new ZbotAutomaticStore(db);
    this.grants = new ZbotGrantStore(db);
    this.companions = new ZbotCompanionStore(db);
    this.discussions = new ZbotDiscussionStore(db);
  }

  static async open(path: string, backupDirectory: string): Promise<ZbotStore> {
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    try {
      await sqliteMigrations.migrate(
        db,
        [
          {
            id: "0001_zbot_core",
            appVersion: "4.0.0-openzwork",
            touchedTables: ["zbot_assistants", "zbot_delegations"],
            sql: CORE_SQL,
          },
          {
            id: "0002_zbot_reports",
            appVersion: "4.0.0-openzwork",
            touchedTables: ["zbot_automatic_settings", "zbot_automatic_turns", "zbot_reports"],
            sql: AUTOMATIC_SQL,
          },
          {
            id: "0003_zbot_schedules",
            appVersion: "4.0.0-openzwork",
            touchedTables: ["zbot_automatic_settings", "zbot_automatic_turns"],
            sql: `ALTER TABLE zbot_automatic_settings ADD COLUMN minimum_interval INTEGER NOT NULL DEFAULT 15;
              ALTER TABLE zbot_automatic_turns ADD COLUMN schedule_id TEXT;
              ALTER TABLE zbot_automatic_turns ADD COLUMN scheduled_at INTEGER;
              ALTER TABLE zbot_automatic_turns ADD COLUMN schedule_sends INTEGER NOT NULL DEFAULT 0;
              CREATE INDEX zbot_schedule_slots ON zbot_automatic_turns(schedule_id,scheduled_at) WHERE skipped=0 AND schedule_id IS NOT NULL;`,
          },
          {
            id: "0004_zbot_dispatch_grants",
            appVersion: "4.0.0-openzwork",
            touchedTables: ["zbot_dispatch_grants"],
            sql: GRANT_SQL,
          },
          {
            id: "0005_zbot_companions",
            appVersion: "4.0.0-openzwork",
            touchedTables: ["zbot_assistants"],
            sql: COMPANION_SQL,
          },
          {
            id: "0006_zbot_observation_version",
            appVersion: "4.2.0-openzwork",
            touchedTables: ["zbot_delegations"],
            sql: `ALTER TABLE zbot_delegations ADD COLUMN observed_epoch TEXT;
              ALTER TABLE zbot_delegations ADD COLUMN observed_revision INTEGER;`,
          },
          {
            id: "0007_zbot_discussions",
            appVersion: "4.2.0-openzwork",
            touchedTables: ["zbot_discussions"],
            sql: DISCUSSION_SQL,
          },
          {
            id: "0008_zbot_detach_reports",
            appVersion: "4.2.0-openzwork",
            touchedTables: ["zbot_delegations"],
            sql: DETACH_REPORTS_SQL,
            apply(db) {
              // 表级恢复会保留新列并撤销迁移记账，重入时不能重复加列。
              if (
                !db
                  .prepare("PRAGMA table_info(zbot_delegations)")
                  .all()
                  .some((column) => column.name === "report_detached")
              )
                db.exec(DETACH_REPORTS_SQL);
              // 旧版可能已解绑，升级后不会再次触发 releaseSession。仅回填名册明确无绑定的核心。
              db.exec(`UPDATE zbot_delegations SET report_detached=1
                WHERE settled_at IS NULL AND assistant_id IN (
                  SELECT id FROM zbot_assistants WHERE kind='core' AND session_id IS NULL
                )`);
            },
          },
        ],
        { database: "zbot", backupDirectories: [backupDirectory] },
      );
    } catch (error) {
      db.close();
      throw error;
    }
    return new ZbotStore(db);
  }

  close(): void {
    this.db.close();
  }

  getAssistant(id: string): ZbotAssistantRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM zbot_assistants WHERE id = ? AND lifecycle='ready'")
      .get(id);
    return row ? toAssistant(row as Row) : undefined;
  }

  /** 名册中会话对应的助理；会话不在名册时返回 undefined。 */
  findAssistantBySession(sourceServerId: string, sessionId: string): ZbotAssistantRow | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM zbot_assistants WHERE source_server_id = ? AND session_id = ? AND lifecycle='ready'",
      )
      .get(sourceServerId, sessionId);
    return row ? toAssistant(row as Row) : undefined;
  }

  listAssistants(): ZbotAssistantRow[] {
    return this.db
      .prepare("SELECT * FROM zbot_assistants WHERE lifecycle='ready' ORDER BY created_at")
      .all()
      .map((row) => toAssistant(row as Row));
  }

  /** 工作区目录属于哪位助理：按准备时的规范化目录或核心会话记录的目录匹配。 */
  findAssistantByWorkspace(workspacePath: string): ZbotAssistantRow | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM zbot_assistants WHERE lifecycle='ready' AND (workspace_path = ? OR session_workspace_path = ?) LIMIT 1",
      )
      .get(workspacePath, workspacePath);
    return row ? toAssistant(row as Row) : undefined;
  }

  saveModelSettings(assistantId: string, settings: ZbotModelSettings, now: number): boolean {
    const result = this.db
      .prepare(
        "UPDATE zbot_assistants SET model_settings = ?, updated_at = ? WHERE id = ? AND lifecycle='ready'",
      )
      .run(JSON.stringify(settings), now, assistantId);
    return result.changes === 1;
  }

  /** 记录已交给会话的对话模型；只在会话仍是记录中的那条时写入。 */
  setChatApplied(assistantId: string, sessionId: string, selection: ModelSelection): void {
    this.db
      .prepare("UPDATE zbot_assistants SET chat_model_applied = ? WHERE id = ? AND session_id = ?")
      .run(JSON.stringify(selection), assistantId, sessionId);
  }

  saveCore(input: { workspacePath: string; projectId?: string; now: number }): ZbotAssistantRow {
    this.db
      .prepare(
        `INSERT INTO zbot_assistants (id, kind, name, workspace_path, project_id, created_at, updated_at)
         VALUES ('core', 'core', 'Zbot', @workspace, @project, @now, @now)
         ON CONFLICT(id) DO UPDATE SET workspace_path = @workspace, project_id = COALESCE(@project, zbot_assistants.project_id), updated_at = @now`,
      )
      .run({ workspace: input.workspacePath, project: input.projectId ?? null, now: input.now });
    return this.getAssistant("core")!;
  }

  /** 小 bot 改名：同时同步 name 与 profile_name，避免派工目标等读取 name 的位置保留旧名字。 */
  setProfileName(assistantId: string, name: string, now: number): void {
    this.db
      .prepare(
        "UPDATE zbot_assistants SET name = @name, profile_name = @name, updated_at = @now WHERE id = @id AND lifecycle='ready'",
      )
      .run({ id: assistantId, name, now });
  }

  /** 只在尚未记录会话时写入，返回最终记录的会话。 */
  adoptSession(assistantId: string, session: ZbotSessionRef, now: number): ZbotAssistantRow {
    this.db
      .prepare(
        `UPDATE zbot_assistants SET source_server_id = @source, session_workspace_path = @workspace,
           session_workspace_identity = @identity, session_id = @session, updated_at = @now
         WHERE id = @id AND session_id IS NULL`,
      )
      .run({
        id: assistantId,
        source: session.sourceServerId,
        workspace: session.workspacePath,
        identity: session.workspaceIdentity ?? null,
        session: session.sessionId,
        now,
      });
    return this.getAssistant(assistantId)!;
  }

  /** 原会话确认已删除后清除绑定，下一条会话重新成为核心会话。 */
  releaseSession(assistantId: string, sessionId: string, now: number): void {
    inZbotTransaction(this.db, () => {
      const released = this.db
        .prepare(
          `UPDATE zbot_assistants SET source_server_id = NULL, session_workspace_path = NULL,
             session_workspace_identity = NULL, session_id = NULL, chat_model_applied = NULL, updated_at = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(now, assistantId, sessionId);
      // 换核心后旧委托仍更新工作台，但不能把后来产生的事件投给新核心。
      // 仅真正解除绑定的窗口处理，避免迟到的重复解绑切断新会话的委托。
      if (released.changes === 1)
        this.db
          .prepare(
            "UPDATE zbot_delegations SET report_detached=1 WHERE assistant_id=? AND settled_at IS NULL",
          )
          .run(assistantId);
    });
  }

  /** 已存在同一命令的委托时不重复写入，返回 false。 */
  insertDelegation(input: NewDelegation): { id: string; inserted: boolean } {
    return inZbotTransaction(this.db, () => {
      // 提交与回执之间也可能换绑。与解绑在同一个写锁下复核，不能只在 await 前检查。
      const source = input.reportTo;
      const current = this.getAssistant(input.assistantId)?.session;
      const detached =
        source !== undefined &&
        (!source ||
          !current ||
          source.sourceServerId !== current.sourceServerId ||
          source.sessionId !== current.sessionId ||
          resolveWorkspaceKey(source) !== resolveWorkspaceKey(current));
      return this.writeNewDelegation(input, detached);
    });
  }

  /** 总览补登记不能阻塞在另一窗口的写锁上。只在本连接的同步事务期间关闭等待。 */
  insertDelegationWithoutWaiting(input: NewDelegation): void {
    const timeout = Number(this.db.prepare("PRAGMA busy_timeout").get()!.timeout);
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.insertDelegation(input);
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
  }

  private writeNewDelegation(input: NewDelegation, detached: boolean) {
    const id = delegationId(input.target, input.commandId);
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO zbot_delegations
           (id, assistant_id, source_server_id, workspace_path, workspace_identity, session_id,
            command_id, kind, title, status, revision_of, created_at, report_detached)
         VALUES (@id, @assistant, @source, @workspace, @identity, @session, @command, @kind, @title,
                 'pending', @revision, @created, @detached)`,
      )
      .run({
        id,
        assistant: input.assistantId,
        source: input.target.sourceServerId,
        workspace: input.target.workspacePath,
        identity: input.target.workspaceIdentity ?? null,
        session: input.target.sessionId,
        command: input.commandId,
        kind: input.kind,
        title: input.title,
        revision: input.revisionOf ?? null,
        detached: Number(detached),
        created: input.createdAt,
      });
    return { id, inserted: result.changes === 1 };
  }

  getDelegation(id: string): ZbotDelegation | undefined {
    const row = this.db.prepare("SELECT * FROM zbot_delegations WHERE id = ?").get(id);
    return row ? toDelegation(row as Row) : undefined;
  }

  /** 已结束的委托不再改变状态，只允许补写预览。 */
  updateDelegation(
    id: string,
    patch: DelegationPatch,
    time = Date.now(),
    version?: ObservationVersion,
  ): boolean {
    return inZbotTransaction(this.db, () => this.writeDelegation(id, patch, time, version));
  }

  /** 一批快照共用一次磁盘提交，状态、版本与回流事件同时生效。 */
  applyObservations(updates: readonly ObservationUpdate[], time: number): boolean {
    return inZbotTransaction(this.db, () => {
      let changed = false;
      for (const { id, patch, version } of updates) {
        if (this.writeDelegation(id, patch, time, version)) changed = true;
      }
      return changed;
    });
  }

  private writeDelegation(
    id: string,
    patch: DelegationPatch,
    time: number,
    version?: ObservationVersion,
  ): boolean {
    const row = this.db.prepare("SELECT * FROM zbot_delegations WHERE id=?").get(id);
    if (!row) return false;
    const current = toDelegation(row);
    const settled = current.settledAt !== undefined;
    // 总览与后台可能来自不同窗口。沿用本代际的递增序号，换代只接受基于当前代际发起的观察。
    if (version) {
      if (settled) return false;
      if (row.observed_epoch === version.epoch) {
        if (Number(row.observed_revision) >= version.revision) return false;
      } else if (row.observed_epoch !== version.previousEpoch) return false;
    }
    const next = {
      status: settled ? current.status : (patch.status ?? current.status),
      attention:
        settled || patch.attention === null ? undefined : (patch.attention ?? current.attention),
      title: patch.title ?? current.title,
      preview: patch.preview != null ? clipReplyPreview(patch.preview) : current.preview,
      settledAt: settled ? current.settledAt : patch.settledAt,
    };
    const reportable =
      next.status !== current.status ||
      next.attention?.kind !== current.attention?.kind ||
      next.attention?.message !== current.attention?.message;
    const result = this.db
      .prepare(
        `UPDATE zbot_delegations SET status = @status, attention_kind = @kind, attention_message = @message,
           title = @title, preview = @preview, settled_at = @settled,
           observed_epoch = @epoch, observed_revision = @revision
         WHERE id = @id`,
      )
      .run({
        id,
        status: next.status,
        kind: next.attention?.kind ?? null,
        message: next.attention?.message ?? null,
        title: next.title,
        preview: next.preview ?? null,
        settled: next.settledAt ?? null,
        epoch: version?.epoch ?? row.observed_epoch ?? null,
        revision: version?.revision ?? row.observed_revision ?? null,
      });
    if (result.changes === 1 && reportable && !row.report_detached) {
      const recipient = this.getAssistant(current.assistantId)?.session;
      if (recipient) {
        const content =
          next.status === "completed"
            ? (patch.completion ?? completionReply(patch.preview))
            : next.status === "failed" && patch.cancelledBeforeStart
              ? { detail: "目标输入在执行前已取消。" }
              : undefined;
        this.automatic.enqueue({ ...current, ...next }, recipient, time, content);
      }
    }
    return result.changes === 1 && (!version || reportable);
  }

  private openRows(status?: "needs_attention") {
    return this.db
      .prepare(
        "SELECT * FROM zbot_delegations WHERE settled_at IS NULL AND (? IS NULL OR status=?) ORDER BY created_at, rowid",
      )
      .all(status ?? null, status ?? null);
  }

  openDelegations(): ZbotDelegation[] {
    return this.openRows().map(toDelegation);
  }

  openForTracking(status?: "needs_attention"): TrackedDelegation[] {
    return this.openRows(status).map((row) => ({
      ...toDelegation(row),
      observedEpoch: text(row.observed_epoch) ?? null,
      observedRevision: typeof row.observed_revision === "number" ? row.observed_revision : null,
    }));
  }

  recentSettled(limit: number): ZbotDelegation[] {
    return this.db
      .prepare(
        "SELECT * FROM zbot_delegations WHERE settled_at IS NOT NULL ORDER BY settled_at DESC LIMIT ?",
      )
      .all(limit)
      .map((row) => toDelegation(row as Row));
  }

  /** 已结束的委托只保留最近 SETTLED_DELEGATION_LIMIT 条。 */
  pruneSettled(): void {
    this.db
      .prepare(
        `DELETE FROM zbot_delegations WHERE settled_at IS NOT NULL AND id NOT IN (
           SELECT id FROM zbot_delegations WHERE settled_at IS NOT NULL
           ORDER BY settled_at DESC LIMIT ?)`,
      )
      .run(SETTLED_DELEGATION_LIMIT);
  }
}

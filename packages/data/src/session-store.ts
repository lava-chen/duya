/**
 * SessionStore — sessions table CRUD + draft + extensions + LIKE search.
 *
 * The `sessions` table is the metadata index for chat sessions. The message
 * payload lives in rollout files (see MessageLog); `rollout_path` is the bridge.
 * Legacy or subsystem-specific fields are
 * stored in the `extensions` JSON column, accessed via key-level get/set.
 *
 * Search uses parameterized LIKE (no FTS) — at session-count scale (thousands)
 * LIKE is competitive with FTS5 and handles CJK substrings better (unicode61
 * does not segment Chinese). See design doc decision 2.
 */

import type { Migration, SqliteDatabase } from './core-database.js';
import type {
  SessionEnvironment,
  SessionRunStatus,
  SessionSource,
} from '@duya/agent-protocol/session-api';

// ─── Inline types ───

export function inferSessionSource(id: string, parentSessionId?: string | null): SessionSource {
  if (id.startsWith('cron:')) return 'automations';
  if (id.startsWith('gw-')) return 'gateway';
  if (id.startsWith('wakeless-')) return 'wakeup';
  if (parentSessionId) return 'subagent';
  return 'desktop';
}

export function inferSessionEnvironment(workingDirectory?: string | null): SessionEnvironment {
  if (workingDirectory && (workingDirectory.includes('/worktrees/') || workingDirectory.includes('\\worktrees\\'))) {
    return 'worktree';
  }
  return 'local';
}

export interface CoreSession {
  id: string;
  title: string;
  workingDirectory: string;
  projectName: string;
  status: string;
  model: string;
  providerId: string;
  mode: string;
  permissionMode: string;
  agentProfileId: string | null;
  parentSessionId: string | null;
  agentType: string;
  agentName: string;
  draft: string | null;
  extensions: Record<string, unknown>;
  rolloutPath: string | null;
  /**
   * Plan 549 (Track A): unix-ms timestamp set when the session was archived.
   * Null while the session is active or deleted. Used to render the
   * "Archived X days ago" label in the sidebar and to gate purge-by-age
   * future work.
   */
  archivedAt: number | null;
  /**
   * Plan 549 (Track A): rollout-relative path where the JSONL lives after
   * archive. Null while the session is active or when there is no rollout
   * file to move.
   *
   * Plan 582 (G1) changed the shape from a single file path to the archive
   * DIRECTORY `<rolloutRoot>/archived/<YYYY-MM-DD>/<full rel path>`: a
   * rotated session's history spans sibling `archive-<g>.jsonl` files that
   * must move together, and mirroring the full relative path makes
   * unarchive a pure prefix strip that is lossless and collision-free
   * between two bot sessions archived on the same day. See
   * `resolveArchivedPath` / `archivedDirFor` in archive-paths.ts.
   */
  archivedPath: string | null;
  /**
   * Plan 582 (G4): unix-ms of the last time the user actually USED this
   * session, i.e. the last time a turn started. Deliberately NOT the same as
   * `updatedAt`: housekeeping writes (archiving, pinning, renaming) bump
   * `updatedAt` and must leave this alone, or the sidebar order would churn
   * every time the user tidies up. This is the sidebar's sort key.
   */
  recencyAt: number | null;
  /**
   * Plan 582 (G4): unix-ms of the most recent turn boundary, kept separately
   * from `recencyAt` so "when did the last turn start" stays answerable
   * without parsing the rollout file.
   */
  lastTurnStartedAt: number | null;
  /** Persisted task/run status orthogonal to lifecycle `status`. */
  runStatus: SessionRunStatus;
  /** Creation surface/origin (desktop, cli, web, automations, gateway, etc.). */
  source: SessionSource;
  /** Execution environment (local, worktree, cloud). */
  environment: SessionEnvironment;
  /** Unix-ms timestamp of newest unseen output, or null when read. */
  unreadAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SessionCreateInput {
  id: string;
  title?: string;
  workingDirectory?: string;
  projectName?: string;
  status?: string;
  model?: string;
  providerId?: string;
  mode?: string;
  permissionMode?: string;
  agentProfileId?: string | null;
  parentSessionId?: string | null;
  agentType?: string;
  agentName?: string;
  draft?: string | null;
  extensions?: Record<string, unknown>;
  rolloutPath?: string | null;
  archivedAt?: number | null;
  archivedPath?: string | null;
  /**
   * Plan 582 (G4). Only a deliberate caller advances recency — the
   * `turn_started` writer in MessageLog. `update()` bumps `updated_at` on
   * every call but never touches these, which is what keeps archiving,
   * renaming and pinning out of the sidebar's sort order.
   */
  recencyAt?: number | null;
  lastTurnStartedAt?: number | null;
  runStatus?: SessionRunStatus;
  source?: SessionSource;
  environment?: SessionEnvironment;
  unreadAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface SessionPatch {
  title?: string;
  workingDirectory?: string;
  projectName?: string;
  status?: string;
  model?: string;
  providerId?: string;
  mode?: string;
  permissionMode?: string;
  agentProfileId?: string | null;
  parentSessionId?: string | null;
  agentType?: string;
  agentName?: string;
  draft?: string | null;
  rolloutPath?: string | null;
  archivedAt?: number | null;
  archivedPath?: string | null;
  /** Plan 582 (G4): opt-in only. See `SessionCreateInput.recencyAt`. */
  recencyAt?: number | null;
  /** Plan 582 (G4): opt-in only. See `SessionCreateInput.lastTurnStartedAt`. */
  lastTurnStartedAt?: number | null;
  runStatus?: SessionRunStatus;
  source?: SessionSource;
  environment?: SessionEnvironment;
  unreadAt?: number | null;
}

export interface SessionListFilter {
  workingDirectory?: string;
  parentSessionId?: string;
  status?: string;
  /** Modes to exclude (e.g. ['automation'] to filter out cron sessions). */
  excludeModes?: string[];
  /**
   * When true, include soft-deleted sessions (status='deleted') in the
   * result. Defaults to false — deleted sessions are filtered out.
   * Used by memory-state catalogSync to preserve tombstone semantics.
   */
  includeDeleted?: boolean;
  /**
   * Plan 506 (C2): when true, include archived sessions (status='archived')
   * in the default result. Defaults to false — the active list hides them;
   * `listArchived` / `list({ status: 'archived' })` is the explicit view.
   */
  includeArchived?: boolean;
  runStatus?: readonly SessionRunStatus[];
  source?: readonly SessionSource[];
  environment?: readonly SessionEnvironment[];
  unreadOnly?: boolean;
}

const SESSION_METADATA_COLUMNS = ['run_status', 'source', 'environment', 'unread_at'] as const;

/**
 * Idempotently ensure the Plan-582+ session metadata columns and indexes exist.
 * Called both by migration 67 and defensively by `SessionStore` construction so
 * databases whose `meta.schema_version` was already >= 67 before this column set
 * landed are still repaired before `create` or `markRead` queries run.
 */
function ensureSessionMetadataColumns(db: SqliteDatabase): void {
  if ((db as { readonly?: boolean }).readonly === true) return;
  const cols = db
    .prepare('PRAGMA table_info(sessions)')
    .all() as Array<{ name: string }>;
  if (cols.length === 0) return;
  const colSet = new Set(cols.map((c) => c.name));
  if (SESSION_METADATA_COLUMNS.every((col) => colSet.has(col))) return;

  if (!colSet.has('run_status')) {
    db.exec("ALTER TABLE sessions ADD COLUMN run_status TEXT NOT NULL DEFAULT 'draft'");
  }
  if (!colSet.has('source')) {
    db.exec("ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'desktop'");
  }
  if (!colSet.has('environment')) {
    db.exec("ALTER TABLE sessions ADD COLUMN environment TEXT NOT NULL DEFAULT 'local'");
  }
  if (!colSet.has('unread_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN unread_at INTEGER');
  }
  // Backfill pre-existing rows deterministically from durable columns.
  db.exec(
    "UPDATE sessions SET run_status = 'done' WHERE run_status = 'draft' AND last_turn_started_at IS NOT NULL",
  );
  db.exec(`
    UPDATE sessions
    SET source = CASE
      WHEN id LIKE 'cron:%' THEN 'automations'
      WHEN id LIKE 'gw-%' THEN 'gateway'
      WHEN id LIKE 'wakeless-%' THEN 'wakeup'
      WHEN parent_session_id IS NOT NULL THEN 'subagent'
      ELSE 'desktop'
    END
    WHERE source = 'desktop'
  `);
  db.exec(`
    UPDATE sessions
    SET environment = 'worktree'
    WHERE environment = 'local'
      AND (working_directory LIKE '%/worktrees/%' OR working_directory LIKE '%\\worktrees\\%')
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_run_status ON sessions(run_status, recency_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_unread ON sessions(unread_at) WHERE unread_at IS NOT NULL',
  );
}

// ─── SessionStore ───

export class SessionStore {
  /** Migration id=2: create sessions table (no FTS). */
  static readonly migrations: Migration[] = [
    {
      id: 2,
      name: 'create_sessions',
      up: (db) => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS sessions (
            id                TEXT PRIMARY KEY,
            title             TEXT NOT NULL DEFAULT 'New Chat',
            working_directory TEXT NOT NULL DEFAULT '',
            project_name      TEXT NOT NULL DEFAULT '',
            status            TEXT NOT NULL DEFAULT 'active',
            model             TEXT NOT NULL DEFAULT '',
            provider_id       TEXT NOT NULL DEFAULT 'env',
            mode              TEXT NOT NULL DEFAULT 'code',
            permission_mode   TEXT NOT NULL DEFAULT 'default',
            agent_profile_id  TEXT,
            parent_session_id TEXT,
            agent_type        TEXT NOT NULL DEFAULT 'main',
            agent_name        TEXT NOT NULL DEFAULT '',
            draft             TEXT,
            extensions        TEXT NOT NULL DEFAULT '{}',
            rollout_path      TEXT,
            created_at        INTEGER NOT NULL,
            updated_at        INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_sessions_working_dir ON sessions(working_directory, updated_at);
          CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
          CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
        `);
      },
    },
    {
      // Plan 549 (Track A): add archive metadata columns. Both nullable so
      // pre-existing rows stay valid; the values only get populated when a
      // session actually transitions to status='archived' via the handler.
      // Idempotent via PRAGMA table_info — see the same pattern used by
      // MessageLog id=13 for `agent_id`.
      id: 26,
      name: 'add_archived_at_and_archived_path_to_sessions',
      up: (db) => {
        const cols = db
          .prepare('PRAGMA table_info(sessions)')
          .all() as Array<{ name: string }>;
        const colSet = new Set(cols.map((c) => c.name));
        if (!colSet.has('archived_at')) {
          db.exec('ALTER TABLE sessions ADD COLUMN archived_at INTEGER');
        }
        if (!colSet.has('archived_path')) {
          db.exec('ALTER TABLE sessions ADD COLUMN archived_path TEXT');
        }
      },
    },
    {
      // Plan 582 (G4): split "this row changed" from "the user was last here".
      //
      // `updated_at` is bumped by every `update()`, which meant that archiving
      // a session — a housekeeping action, not a use of the conversation —
      // moved it to the top of the sidebar. `recency_at` is the ordering key
      // and only advances when a turn actually starts, matching codex
      // `0039_threads_recency_at.sql`. `last_turn_started_at` records the
      // most recent turn boundary on its own, which is what the sidebar can
      // show without having to parse the rollout.
      //
      // Both stay nullable so a row that predates the migration is still
      // valid; the backfill below gives every existing row a starting point.
      id: 34,
      name: 'add_recency_at_and_last_turn_started_at_to_sessions',
      up: (db) => {
        const cols = db
          .prepare('PRAGMA table_info(sessions)')
          .all() as Array<{ name: string }>;
        const colSet = new Set(cols.map((c) => c.name));
        if (!colSet.has('recency_at')) {
          db.exec('ALTER TABLE sessions ADD COLUMN recency_at INTEGER');
        }
        if (!colSet.has('last_turn_started_at')) {
          db.exec('ALTER TABLE sessions ADD COLUMN last_turn_started_at INTEGER');
        }
        // One-shot backfill: before this column existed, the best available
        // proxy for "last used" is "last written".
        db.exec('UPDATE sessions SET recency_at = updated_at WHERE recency_at IS NULL');

        // `idx_sessions_updated` served the old `ORDER BY updated_at DESC`.
        // Replace it with indexes that match the new ORDER BY, including the
        // working_directory-prefixed variant that `list({ workingDirectory })`
        // needs so the filtered sidebar path stays index-covered.
        db.exec('DROP INDEX IF EXISTS idx_sessions_updated');
        db.exec(
          'CREATE INDEX IF NOT EXISTS idx_sessions_recency ON sessions(recency_at DESC, id DESC)',
        );
        db.exec('DROP INDEX IF EXISTS idx_sessions_working_dir');
        db.exec(
          'CREATE INDEX IF NOT EXISTS idx_sessions_working_dir ON sessions(working_directory, recency_at DESC, id DESC)',
        );
      },
    },
    {
      // Persist orthogonal sidebar/session metadata so multi-dimension grouping,
      // status filtering, and cross-client unread state are backed by SQLite
      // instead of renderer-only heuristics.
      id: 67,
      name: 'add_session_metadata_columns_to_sessions',
      up: (db) => {
        ensureSessionMetadataColumns(db);
      },
    },
  ];

  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
    ensureSessionMetadataColumns(db);
  }

  // ─── CRUD ───

  create(input: SessionCreateInput): CoreSession {
    const now = Date.now();
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? createdAt;
    const runStatus = input.runStatus ?? (input.lastTurnStartedAt ? 'done' : 'draft');
    const source = input.source ?? inferSessionSource(input.id, input.parentSessionId);
    const environment = input.environment ?? inferSessionEnvironment(input.workingDirectory);
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, title, working_directory, project_name, status, model, provider_id,
          mode, permission_mode, agent_profile_id, parent_session_id, agent_type,
          agent_name, draft, extensions, rollout_path, archived_at, archived_path,
          recency_at, last_turn_started_at, run_status, source, environment, unread_at,
          created_at, updated_at
        ) VALUES (
          @id, @title, @working_directory, @project_name, @status, @model, @provider_id,
          @mode, @permission_mode, @agent_profile_id, @parent_session_id, @agent_type,
          @agent_name, @draft, @extensions, @rollout_path, @archived_at, @archived_path,
          @recency_at, @last_turn_started_at, @run_status, @source, @environment, @unread_at,
          @created_at, @updated_at
        )`,
      )
      .run({
        id: input.id,
        title: input.title ?? 'New Chat',
        working_directory: input.workingDirectory ?? '',
        project_name: input.projectName ?? '',
        status: input.status ?? 'active',
        model: input.model ?? '',
        provider_id: input.providerId ?? 'env',
        mode: input.mode ?? 'code',
        permission_mode: input.permissionMode ?? 'default',
        agent_profile_id: input.agentProfileId ?? null,
        parent_session_id: input.parentSessionId ?? null,
        agent_type: input.agentType ?? 'main',
        agent_name: input.agentName ?? '',
        draft: input.draft ?? null,
        extensions: JSON.stringify(input.extensions ?? {}),
        rollout_path: input.rolloutPath ?? null,
        archived_at: input.archivedAt ?? null,
        archived_path: input.archivedPath ?? null,
        // Plan 582 (G4): a brand-new session has just been used, so it starts
        // at the top of the recency order. Without this it would sort last
        // until its first turn_started event lands.
        recency_at: input.recencyAt ?? updatedAt,
        last_turn_started_at: input.lastTurnStartedAt ?? null,
        run_status: runStatus,
        source,
        environment,
        unread_at: input.unreadAt ?? null,
        created_at: createdAt,
        updated_at: updatedAt,
      });
    return this.get(input.id)!;
  }

  get(id: string): CoreSession | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? rowToSession(row as SessionRow) : null;
  }

  update(id: string, patch: SessionPatch): void {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    if (patch.title !== undefined) { sets.push('title = @title'); params.title = patch.title; }
    if (patch.workingDirectory !== undefined) { sets.push('working_directory = @working_directory'); params.working_directory = patch.workingDirectory; }
    if (patch.projectName !== undefined) { sets.push('project_name = @project_name'); params.project_name = patch.projectName; }
    if (patch.status !== undefined) { sets.push('status = @status'); params.status = patch.status; }
    if (patch.model !== undefined) { sets.push('model = @model'); params.model = patch.model; }
    if (patch.providerId !== undefined) { sets.push('provider_id = @provider_id'); params.provider_id = patch.providerId; }
    if (patch.mode !== undefined) { sets.push('mode = @mode'); params.mode = patch.mode; }
    if (patch.permissionMode !== undefined) { sets.push('permission_mode = @permission_mode'); params.permission_mode = patch.permissionMode; }
    if (patch.agentProfileId !== undefined) { sets.push('agent_profile_id = @agent_profile_id'); params.agent_profile_id = patch.agentProfileId; }
    if (patch.parentSessionId !== undefined) { sets.push('parent_session_id = @parent_session_id'); params.parent_session_id = patch.parentSessionId; }
    if (patch.agentType !== undefined) { sets.push('agent_type = @agent_type'); params.agent_type = patch.agentType; }
    if (patch.agentName !== undefined) { sets.push('agent_name = @agent_name'); params.agent_name = patch.agentName; }
    if (patch.draft !== undefined) { sets.push('draft = @draft'); params.draft = patch.draft; }
    if (patch.rolloutPath !== undefined) { sets.push('rollout_path = @rollout_path'); params.rollout_path = patch.rolloutPath; }
    if (patch.archivedAt !== undefined) { sets.push('archived_at = @archived_at'); params.archived_at = patch.archivedAt; }
    if (patch.archivedPath !== undefined) { sets.push('archived_path = @archived_path'); params.archived_path = patch.archivedPath; }
    if (patch.recencyAt !== undefined) { sets.push('recency_at = @recency_at'); params.recency_at = patch.recencyAt; }
    if (patch.lastTurnStartedAt !== undefined) { sets.push('last_turn_started_at = @last_turn_started_at'); params.last_turn_started_at = patch.lastTurnStartedAt; }
    if (patch.runStatus !== undefined) { sets.push('run_status = @run_status'); params.run_status = patch.runStatus; }
    if (patch.source !== undefined) { sets.push('source = @source'); params.source = patch.source; }
    if (patch.environment !== undefined) { sets.push('environment = @environment'); params.environment = patch.environment; }
    if (patch.unreadAt !== undefined) { sets.push('unread_at = @unread_at'); params.unread_at = patch.unreadAt; }
    if (sets.length === 0) return;
    // Plan 582 (G4): `updated_at` tracks "this row changed"; `recency_at`
    // tracks "the user was last here" and is written only by the explicit
    // patch fields above. Conflating them is what made archiving reorder the
    // sidebar.
    sets.push('updated_at = @updated_at');
    params.updated_at = Date.now();
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }

  list(filter: SessionListFilter = {}): CoreSession[] {
    const conditions: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.workingDirectory !== undefined) {
      conditions.push('working_directory = @working_directory');
      params.working_directory = filter.workingDirectory;
    }
    if (filter.parentSessionId !== undefined) {
      conditions.push('parent_session_id = @parent_session_id');
      params.parent_session_id = filter.parentSessionId;
    }
    if (filter.status !== undefined) {
      conditions.push('status = @status');
      params.status = filter.status;
    } else {
      // Plan 506 (C2): archived sessions leave the default active list —
      // they remain readable via `list({ status: 'archived' })` or the
      // includeArchived escape hatch, and unarchive is always available.
      if (!filter.includeDeleted && !filter.includeArchived) {
        conditions.push("status NOT IN ('deleted', 'archived')");
      } else if (!filter.includeDeleted) {
        conditions.push("status != 'deleted'");
      } else if (!filter.includeArchived) {
        conditions.push("status != 'archived'");
      }
    }
    if (filter.excludeModes && filter.excludeModes.length > 0) {
      const placeholders = filter.excludeModes.map((_, i) => `@em${i}`).join(',');
      conditions.push(`mode NOT IN (${placeholders})`);
      filter.excludeModes.forEach((m, i) => { params[`em${i}`] = m; });
    }
    if (filter.runStatus && filter.runStatus.length > 0) {
      const placeholders = filter.runStatus.map((_, i) => `@rs${i}`).join(',');
      conditions.push(`run_status IN (${placeholders})`);
      filter.runStatus.forEach((rs, i) => { params[`rs${i}`] = rs; });
    }
    if (filter.source && filter.source.length > 0) {
      const placeholders = filter.source.map((_, i) => `@src${i}`).join(',');
      conditions.push(`source IN (${placeholders})`);
      filter.source.forEach((src, i) => { params[`src${i}`] = src; });
    }
    if (filter.environment && filter.environment.length > 0) {
      const placeholders = filter.environment.map((_, i) => `@env${i}`).join(',');
      conditions.push(`environment IN (${placeholders})`);
      filter.environment.forEach((env, i) => { params[`env${i}`] = env; });
    }
    if (filter.unreadOnly) {
      conditions.push('unread_at IS NOT NULL');
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    // Plan 582 (G4): sort by recency, not by "last time the row was written",
    // so housekeeping (archive/pin/rename) does not reorder the sidebar. The
    // `id DESC` tiebreak matches `listSummaries` — without it, sessions
    // sharing a millisecond come back in whatever order SQLite feels like.
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY recency_at DESC, id DESC`)
      .all(params) as SessionRow[];
    return rows.map(rowToSession);
  }

  /** Clear unread stamp on a single session without bumping recency_at. */
  markRead(id: string): boolean {
    const result = this.db
      .prepare('UPDATE sessions SET unread_at = NULL WHERE id = ? AND unread_at IS NOT NULL')
      .run(id);
    return result.changes > 0;
  }

  /** Clear unread stamps across all sessions without bumping recency_at. */
  markAllRead(): number {
    const result = this.db
      .prepare('UPDATE sessions SET unread_at = NULL WHERE unread_at IS NOT NULL')
      .run();
    return result.changes;
  }

  /** Soft-delete all non-deleted sessions (optionally including archived). */
  softDeleteAll(includeArchived = true): number {
    const sql = includeArchived
      ? "UPDATE sessions SET status = 'deleted', updated_at = ? WHERE status != 'deleted'"
      : "UPDATE sessions SET status = 'deleted', updated_at = ? WHERE status NOT IN ('deleted', 'archived')";
    const result = this.db.prepare(sql).run(Date.now());
    return result.changes;
  }

  /** Hard-delete every session row and return the removed session IDs. */
  hardDeleteAll(): string[] {
    const rows = this.db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>;
    this.db.prepare('DELETE FROM sessions').run();
    return rows.map((r) => r.id);
  }

  /** Hard delete. Test/rollback only — runtime deletion uses `status='deleted'`. */
  delete(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  // ─── Draft ───

  saveDraft(id: string, draft: string): void {
    this.db
      .prepare('UPDATE sessions SET draft = ?, updated_at = ? WHERE id = ?')
      .run(draft, Date.now(), id);
  }

  getDraft(id: string): string {
    const row = this.db
      .prepare('SELECT draft FROM sessions WHERE id = ?')
      .get(id) as { draft: string | null } | undefined;
    return row?.draft ?? '';
  }

  // ─── Extensions (key-level JSON access) ───

  getExtension(id: string, key: string): unknown {
    const row = this.db
      .prepare('SELECT extensions FROM sessions WHERE id = ?')
      .get(id) as { extensions: string } | undefined;
    if (!row) return undefined;
    try {
      const ext = JSON.parse(row.extensions) as Record<string, unknown>;
      return ext[key];
    } catch {
      return undefined;
    }
  }

  setExtension(id: string, key: string, value: unknown): void {
    const row = this.db
      .prepare('SELECT extensions FROM sessions WHERE id = ?')
      .get(id) as { extensions: string } | undefined;
    const ext: Record<string, unknown> = row ? safeParse(row.extensions) : {};
    ext[key] = value;
    this.db
      .prepare('UPDATE sessions SET extensions = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(ext), Date.now(), id);
  }

  /** Atomically advance the execution cursor and journal, preserving unrelated extensions. */
  compareAndSetExecutionLocation(
    id: string,
    expectedRevision: number,
    expectedCwd: string,
    state: import('@duya/agent-protocol').SessionCheckoutState,
  ): boolean {
    const result = this.db.prepare(`UPDATE sessions SET
      working_directory = @cwd,
      extensions = json_set(extensions, '$.executionLocation', json(@state), '$.checkout', json(@checkout)),
      updated_at = @now
      WHERE id = @id AND working_directory = @expectedCwd
      AND COALESCE(json_extract(extensions, '$.executionLocation.revision'), 0) = @expectedRevision`).run({
      id, expectedRevision, expectedCwd, cwd: state.cwd,
      state: JSON.stringify(state), checkout: JSON.stringify(state.checkout), now: Date.now(),
    });
    return result.changes === 1;
  }

  // ─── Rollout path ───

  getRolloutPath(id: string): string | null {
    const row = this.db
      .prepare('SELECT rollout_path FROM sessions WHERE id = ?')
      .get(id) as { rollout_path: string | null } | undefined;
    return row?.rollout_path ?? null;
  }

  setRolloutPath(id: string, rolloutPath: string): void {
    this.db
      .prepare('UPDATE sessions SET rollout_path = ?, updated_at = ? WHERE id = ?')
      .run(rolloutPath, Date.now(), id);
  }

  // ─── Search ───

  /**
   * LIKE search over title / project_name / agent_name. Escapes `%` `_` `\`,
   * excludes soft-deleted sessions, sorts by updated_at DESC.
   */
  search(query: string, limit = 50): CoreSession[] {
    const escaped = escapeLike(query);
    const pattern = `%${escaped}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE status != 'deleted'
           AND (title LIKE @pattern ESCAPE '\\'
                OR project_name LIKE @pattern ESCAPE '\\'
                OR agent_name LIKE @pattern ESCAPE '\\')
         ORDER BY updated_at DESC
         LIMIT @limit`,
      )
      .all({ pattern, limit }) as SessionRow[];
    return rows.map(rowToSession);
  }

  // ─── Summaries (CLI control plane) ───

  /**
   * List top-level user-visible sessions with a `message_count` aggregate
   * from `message_index`. Mirrors the legacy `listSessionSummaries` SQL
   * (Plan 99 P3) but reads from the core `sessions` + `message_index`
   * tables. Filters: not deleted, not automation, not gateway, no parent.
   * Sorted by updated_at DESC, id DESC (deterministic).
   */
  listSummaries(opts: SessionSummaryOptions = {}): SessionSummary[] {
    const limit = clampLimit(opts.limit ?? SESSION_LIST_DEFAULT_LIMIT);
    const offset = clampOffset(opts.offset ?? 0);
    const rows = this.db
      .prepare(
        `SELECT
           s.id,
           s.title,
           s.created_at,
           s.updated_at,
           s.model,
           (SELECT COUNT(*) FROM message_index WHERE session_id = s.id) AS message_count
         FROM sessions s
         WHERE s.status != 'deleted'
           AND s.id NOT LIKE 'gw-%'
           AND s.parent_session_id IS NULL
         ORDER BY s.recency_at DESC, s.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as SessionSummary[];
    return rows;
  }

  /**
   * List sessions whose id starts with `rawPrefix` (e.g. `cron:<jobId>:`),
   * with the `message_count` aggregate. Used for cron run history — each cron
   * run is an ordinary session whose id keeps the `cron:<jobId>:...` prefix.
   * `rawPrefix` is treated as a literal prefix (no wildcards): it is escaped
   * and a trailing `%` wildcard is appended.
   */
  listByPrefix(rawPrefix: string, opts: SessionSummaryOptions = {}): SessionSummary[] {
    const limit = clampLimit(opts.limit ?? SESSION_LIST_DEFAULT_LIMIT);
    const offset = clampOffset(opts.offset ?? 0);
    const pattern = `${escapeLike(rawPrefix)}%`;
    const rows = this.db
      .prepare(
        `SELECT
           s.id,
           s.title,
           s.created_at,
           s.updated_at,
           s.model,
           (SELECT COUNT(*) FROM message_index WHERE session_id = s.id) AS message_count
         FROM sessions s
         WHERE s.status != 'deleted'
           AND s.id LIKE @pattern ESCAPE '\\'
         ORDER BY s.updated_at DESC, s.id DESC
         LIMIT @limit OFFSET @offset`,
      )
      .all({ pattern, limit, offset }) as SessionSummary[];
    return rows;
  }

  /**
   * Return a single session summary, or null if the session is not
   * visible (deleted / automation / gateway / sub-agent / missing).
   */
  getSummary(id: string): SessionSummary | null {
    const row = this.db
      .prepare(
        `SELECT
           s.id,
           s.title,
           s.created_at,
           s.updated_at,
           s.model,
           (SELECT COUNT(*) FROM message_index WHERE session_id = s.id) AS message_count
         FROM sessions s
         WHERE s.id = ?
           AND s.status != 'deleted'
           AND s.id NOT LIKE 'gw-%'
           AND s.parent_session_id IS NULL`,
      )
      .get(id) as SessionSummary | undefined;
    return row ?? null;
  }
}

// ─── Session summary DTO + pagination (CLI control plane) ───

/**
 * Safe DTO returned to the CLI control plane. Mirrors the legacy
 * `SessionSummary` shape so renderer / CLI consumers stay unchanged.
 */
export interface SessionSummary {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  model: string;
  message_count: number;
}

export interface SessionSummaryOptions {
  limit?: number;
  offset?: number;
}

/** Bounds for `listSummaries` pagination. */
export const SESSION_LIST_DEFAULT_LIMIT = 20;
export const SESSION_LIST_MIN_LIMIT = 1;
export const SESSION_LIST_MAX_LIMIT = 100;

function clampLimit(raw: number): number {
  if (!Number.isInteger(raw)) {
    throw new InvalidPaginationParam('limit', 'must be an integer');
  }
  if (raw < SESSION_LIST_MIN_LIMIT || raw > SESSION_LIST_MAX_LIMIT) {
    throw new InvalidPaginationParam(
      'limit',
      `must be between ${SESSION_LIST_MIN_LIMIT} and ${SESSION_LIST_MAX_LIMIT}`,
    );
  }
  return raw;
}

function clampOffset(raw: number): number {
  if (!Number.isInteger(raw)) {
    throw new InvalidPaginationParam('offset', 'must be an integer');
  }
  if (raw < 0) {
    throw new InvalidPaginationParam('offset', 'must be a non-negative integer');
  }
  return raw;
}

/**
 * Error thrown when a CLI pagination parameter (limit / offset) is
 * malformed. The CLI handler maps it to a 400 response with
 * `invalid_<param>` code.
 */
export class InvalidPaginationParam extends Error {
  constructor(
    public readonly param: 'limit' | 'offset',
    public readonly reason: string,
  ) {
    super(`Invalid ${param}: ${reason}`);
    this.name = 'InvalidPaginationParam';
  }
}

// ─── Helpers ───

interface SessionRow {
  id: string;
  title: string;
  working_directory: string;
  project_name: string;
  status: string;
  model: string;
  provider_id: string;
  mode: string;
  permission_mode: string;
  agent_profile_id: string | null;
  parent_session_id: string | null;
  agent_type: string;
  agent_name: string;
  draft: string | null;
  extensions: string;
  rollout_path: string | null;
  archived_at: number | null;
  archived_path: string | null;
  recency_at: number | null;
  last_turn_started_at: number | null;
  run_status?: string | null;
  source?: string | null;
  environment?: string | null;
  unread_at?: number | null;
  created_at: number;
  updated_at: number;
}

function isValidRunStatus(value: string | null | undefined): value is SessionRunStatus {
  switch (value) {
    case 'draft':
    case 'running':
    case 'awaiting':
    case 'error':
    case 'done':
      return true;
    default:
      return false;
  }
}

function isValidSource(value: string | null | undefined): value is SessionSource {
  switch (value) {
    case 'desktop':
    case 'cli':
    case 'web':
    case 'automations':
    case 'gateway':
    case 'wakeup':
    case 'subagent':
    case 'api':
      return true;
    default:
      return false;
  }
}

function isValidEnvironment(value: string | null | undefined): value is SessionEnvironment {
  switch (value) {
    case 'local':
    case 'worktree':
    case 'cloud':
      return true;
    default:
      return false;
  }
}

function rowToSession(row: SessionRow): CoreSession {
  const runStatus: SessionRunStatus = isValidRunStatus(row.run_status)
    ? row.run_status
    : row.last_turn_started_at
      ? 'done'
      : 'draft';
  const source: SessionSource = isValidSource(row.source)
    ? row.source
    : inferSessionSource(row.id, row.parent_session_id);
  const environment: SessionEnvironment = isValidEnvironment(row.environment)
    ? row.environment
    : inferSessionEnvironment(row.working_directory);
  return {
    id: row.id,
    title: row.title,
    workingDirectory: row.working_directory,
    projectName: row.project_name,
    status: row.status,
    model: row.model,
    providerId: row.provider_id,
    mode: row.mode,
    permissionMode: row.permission_mode,
    agentProfileId: row.agent_profile_id,
    parentSessionId: row.parent_session_id,
    agentType: row.agent_type,
    agentName: row.agent_name,
    draft: row.draft,
    extensions: safeParse(row.extensions),
    rolloutPath: row.rollout_path,
    archivedAt: row.archived_at,
    archivedPath: row.archived_path,
    recencyAt: row.recency_at,
    lastTurnStartedAt: row.last_turn_started_at,
    runStatus,
    source,
    environment,
    unreadAt: row.unread_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeParse(json: string): Record<string, unknown> {
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Escape LIKE special characters so they match literally. */
function escapeLike(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

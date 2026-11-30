import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionStore, type CoreSession, type SessionCreateInput } from '../session-store';
import { MessageLog } from '../message-log';
import type { SqliteDatabase } from '../database';

describe('SessionStore', () => {
  let tempDir: string;
  let db: SqliteDatabase;
  let store: SessionStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-session-test-'));
    db = new Database(path.join(tempDir, 'core.db')) as unknown as SqliteDatabase;
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    for (const m of SessionStore.migrations) m.up(db);
    // listByPrefix / getSummary aggregate over message_index (MessageLog id=1).
    MessageLog.migrations.find((m) => m.id === 1)!.up(db);
    store = new SessionStore(db);
  });

  afterEach(() => {
    try { db.close(); } catch { /* already closed */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  function createInput(id: string, overrides: Partial<SessionCreateInput> = {}): SessionCreateInput {
    return {
      id,
      createdAt: Date.UTC(2026, 7, 6, 12, 0, 0),
      updatedAt: Date.UTC(2026, 7, 6, 12, 0, 0),
      ...overrides,
    };
  }

  // ─── CRUD ───

  it('create + get round-trips all fields with defaults', () => {
    const session = store.create(createInput('s-1', { title: 'My Chat' }));
    expect(session.id).toBe('s-1');
    expect(session.title).toBe('My Chat');
    expect(session.status).toBe('active');
    expect(session.mode).toBe('code');
    expect(session.providerId).toBe('env');
    expect(session.permissionMode).toBe('default');
    expect(session.agentType).toBe('main');
    expect(session.extensions).toEqual({});
    expect(session.rolloutPath).toBeNull();
    expect(session.draft).toBeNull();

    const fetched = store.get('s-1');
    expect(fetched).toEqual(session);
  });

  it('create persists custom field values', () => {
    const session = store.create(createInput('s-1', {
      title: 'Custom',
      workingDirectory: '/path/to/project',
      projectName: 'my-project',
      mode: 'research',
      providerId: 'anthropic',
      agentName: 'researcher',
      extensions: { conductor_canvas_id: 'canvas-1', system_prompt: 'be helpful' },
      rolloutPath: 'sessions/2026/08/06/s-1-rollout.jsonl',
    }));
    expect(session.workingDirectory).toBe('/path/to/project');
    expect(session.projectName).toBe('my-project');
    expect(session.mode).toBe('research');
    expect(session.providerId).toBe('anthropic');
    expect(session.agentName).toBe('researcher');
    expect(session.extensions).toEqual({ conductor_canvas_id: 'canvas-1', system_prompt: 'be helpful' });
    expect(session.rolloutPath).toBe('sessions/2026/08/06/s-1-rollout.jsonl');
  });

  it('get returns null for non-existent id', () => {
    expect(store.get('nonexistent')).toBeNull();
  });

  it('update patches only the specified fields and bumps updated_at', () => {
    const session = store.create(createInput('s-1'));
    const originalUpdatedAt = session.updatedAt;

    // Wait a bit so Date.now() is different
    const future = originalUpdatedAt + 5000;
    const originalGetNow = Date.now;
    Date.now = () => future;
    try {
      store.update('s-1', { title: 'Updated Title', status: 'archived' });
    } finally {
      Date.now = originalGetNow;
    }

    const updated = store.get('s-1')!;
    expect(updated.title).toBe('Updated Title');
    expect(updated.status).toBe('archived');
    expect(updated.updatedAt).toBe(future);
    // Unspecified fields unchanged
    expect(updated.mode).toBe('code');
    expect(updated.providerId).toBe('env');
  });

  it('update with empty patch is a no-op', () => {
    store.create(createInput('s-1'));
    expect(() => store.update('s-1', {})).not.toThrow();
  });

  it('delete removes the session', () => {
    store.create(createInput('s-1'));
    expect(store.get('s-1')).not.toBeNull();
    store.delete('s-1');
    expect(store.get('s-1')).toBeNull();
  });

  // ─── list with filters ───

  it('list returns all sessions sorted by updated_at DESC', () => {
    store.create(createInput('s-1', { updatedAt: 1000 }));
    store.create(createInput('s-2', { updatedAt: 3000 }));
    store.create(createInput('s-3', { updatedAt: 2000 }));
    const list = store.list();
    expect(list.map((s) => s.id)).toEqual(['s-2', 's-3', 's-1']);
  });

  it('list filters by workingDirectory', () => {
    store.create(createInput('s-1', { workingDirectory: '/proj-A' }));
    store.create(createInput('s-2', { workingDirectory: '/proj-B' }));
    store.create(createInput('s-3', { workingDirectory: '/proj-A' }));
    const list = store.list({ workingDirectory: '/proj-A' });
    expect(list.map((s) => s.id).sort()).toEqual(['s-1', 's-3']);
  });

  it('list filters by parentSessionId', () => {
    store.create(createInput('parent'));
    store.create(createInput('child-1', { parentSessionId: 'parent' }));
    store.create(createInput('child-2', { parentSessionId: 'parent' }));
    store.create(createInput('orphan'));
    const list = store.list({ parentSessionId: 'parent' });
    expect(list.map((s) => s.id).sort()).toEqual(['child-1', 'child-2']);
  });

  it('list filters by status', () => {
    store.create(createInput('s-1', { status: 'active' }));
    store.create(createInput('s-2', { status: 'deleted' }));
    store.create(createInput('s-3', { status: 'archived' }));
    const list = store.list({ status: 'active' });
    expect(list.map((s) => s.id)).toEqual(['s-1']);
  });

  it('list filters by excludeModes', () => {
    store.create(createInput('s-1', { mode: 'code' }));
    store.create(createInput('s-2', { mode: 'automation' }));
    store.create(createInput('s-3', { mode: 'research' }));
    const list = store.list({ excludeModes: ['automation'] });
    const ids = list.map((s) => s.id).sort();
    expect(ids).toEqual(['s-1', 's-3']);
  });

  it('listByPrefix matches the id prefix with a message_count aggregate', () => {
    store.create(createInput('cron:job1:1:r1'));
    store.create(createInput('cron:job1:2:r2'));
    store.create(createInput('cron:job2:1:r1'));
    store.create(createInput('other-1'));
    const rows = store.listByPrefix('cron:job1:', { limit: 10, offset: 0 });
    expect(rows.map((r) => r.id).sort()).toEqual(['cron:job1:1:r1', 'cron:job1:2:r2']);
    expect(rows[0]).toHaveProperty('message_count');
  });

  it('listByPrefix escapes LIKE special characters in the prefix', () => {
    store.create(createInput('cron:a%b:1:r1'));
    store.create(createInput('cron:axxb:1:r1'));
    const rows = store.listByPrefix('cron:a%b:', {});
    expect(rows.map((r) => r.id)).toEqual(['cron:a%b:1:r1']);
  });

  // ─── draft ───

  it('saveDraft / getDraft round-trip', () => {
    store.create(createInput('s-1'));
    expect(store.getDraft('s-1')).toBe('');
    store.saveDraft('s-1', 'draft text');
    expect(store.getDraft('s-1')).toBe('draft text');
    store.saveDraft('s-1', 'overwritten');
    expect(store.getDraft('s-1')).toBe('overwritten');
  });

  it('getDraft returns empty string for non-existent session', () => {
    expect(store.getDraft('nonexistent')).toBe('');
  });

  // ─── extensions ───

  it('getExtension / setExtension work at key level', () => {
    store.create(createInput('s-1'));
    expect(store.getExtension('s-1', 'conductor_canvas_id')).toBeUndefined();

    store.setExtension('s-1', 'conductor_canvas_id', 'canvas-abc');
    expect(store.getExtension('s-1', 'conductor_canvas_id')).toBe('canvas-abc');

    store.setExtension('s-1', 'system_prompt', 'be helpful');
    expect(store.getExtension('s-1', 'system_prompt')).toBe('be helpful');
    // First key is preserved
    expect(store.getExtension('s-1', 'conductor_canvas_id')).toBe('canvas-abc');
  });

  it('setExtension preserves other keys', () => {
    store.create(createInput('s-1', { extensions: { keyA: 'a', keyB: 'b' } }));
    store.setExtension('s-1', 'keyC', 'c');
    expect(store.getExtension('s-1', 'keyA')).toBe('a');
    expect(store.getExtension('s-1', 'keyB')).toBe('b');
    expect(store.getExtension('s-1', 'keyC')).toBe('c');
  });

  it('getExtension returns undefined for non-existent session', () => {
    expect(store.getExtension('nonexistent', 'key')).toBeUndefined();
  });

  it('setExtension handles object values', () => {
    store.create(createInput('s-1'));
    const obj = { nested: { value: 42 } };
    store.setExtension('s-1', 'config', obj);
    expect(store.getExtension('s-1', 'config')).toEqual(obj);
  });

  // ─── rollout path ───

  it('getRolloutPath / setRolloutPath round-trip', () => {
    store.create(createInput('s-1'));
    expect(store.getRolloutPath('s-1')).toBeNull();

    store.setRolloutPath('s-1', 'sessions/2026/08/06/s-1-rollout.jsonl');
    expect(store.getRolloutPath('s-1')).toBe('sessions/2026/08/06/s-1-rollout.jsonl');
  });

  it('getRolloutPath returns null for non-existent session', () => {
    expect(store.getRolloutPath('nonexistent')).toBeNull();
  });

  // ─── search ───

  it('search hits title', () => {
    store.create(createInput('s-1', { title: 'Bug Fix Discussion' }));
    store.create(createInput('s-2', { title: 'Feature Planning' }));
    const results = store.search('Bug');
    expect(results.map((s) => s.id)).toEqual(['s-1']);
  });

  it('search hits project_name', () => {
    store.create(createInput('s-1', { projectName: 'duya-agent' }));
    store.create(createInput('s-2', { projectName: 'other-project' }));
    const results = store.search('duya');
    expect(results.map((s) => s.id)).toEqual(['s-1']);
  });

  it('search hits agent_name', () => {
    store.create(createInput('s-1', { agentName: 'researcher' }));
    store.create(createInput('s-2', { agentName: 'coder' }));
    const results = store.search('research');
    expect(results.map((s) => s.id)).toEqual(['s-1']);
  });

  it('search matches Chinese substrings', () => {
    store.create(createInput('s-1', { title: '关于性能优化的讨论' }));
    store.create(createInput('s-2', { title: '其他话题' }));
    const results = store.search('性能');
    expect(results.map((s) => s.id)).toEqual(['s-1']);
  });

  it('search excludes soft-deleted sessions', () => {
    store.create(createInput('s-1', { title: 'Bug Fix', status: 'deleted' }));
    store.create(createInput('s-2', { title: 'Bug Report', status: 'active' }));
    const results = store.search('Bug');
    expect(results.map((s) => s.id)).toEqual(['s-2']);
  });

  it('search escapes % literal so it does not act as wildcard', () => {
    store.create(createInput('s-1', { title: '50% off sale' }));
    store.create(createInput('s-2', { title: 'something else' }));
    // Searching for '%' literally should only match s-1, not everything
    const results = store.search('%');
    expect(results.map((s) => s.id)).toEqual(['s-1']);
  });

  it('search escapes _ literal so it does not act as single-char wildcard', () => {
    store.create(createInput('s-1', { title: 'a_b' }));
    store.create(createInput('s-2', { title: 'aXb' }));
    // Searching for 'a_b' literally should only match s-1, not s-2
    const results = store.search('a_b');
    expect(results.map((s) => s.id)).toEqual(['s-1']);
  });

  it('search respects limit', () => {
    for (let i = 0; i < 5; i++) {
      store.create(createInput(`s-${i}`, { title: `Bug ${i}` }));
    }
    const results = store.search('Bug', 2);
    expect(results).toHaveLength(2);
  });

  // ─── Plan 506 (C2): archived sessions ───

  it('list hides archived sessions by default (Plan 506 C2)', () => {
    store.create(createInput('s-active'));
    store.create(createInput('s-archived', { status: 'archived' }));
    store.create(createInput('s-deleted', { status: 'deleted' }));

    expect(store.list().map((s) => s.id)).toEqual(['s-active']);
  });

  it('list({ includeArchived: true }) reveals archived sessions but not deleted', () => {
    store.create(createInput('s-active'));
    store.create(createInput('s-archived', { status: 'archived' }));
    store.create(createInput('s-deleted', { status: 'deleted' }));

    const ids = store.list({ includeArchived: true }).map((s) => s.id).sort();
    expect(ids).toEqual(['s-active', 's-archived']);
  });

  it('list({ includeDeleted: true }) still hides archived sessions', () => {
    store.create(createInput('s-active'));
    store.create(createInput('s-archived', { status: 'archived' }));
    store.create(createInput('s-deleted', { status: 'deleted' }));

    const ids = store.list({ includeDeleted: true }).map((s) => s.id).sort();
    expect(ids).toEqual(['s-active', 's-deleted']);
  });

  it('list({ status: "archived" }) is the explicit archived view', () => {
    store.create(createInput('s-active'));
    store.create(createInput('s-archived', { status: 'archived' }));

    expect(store.list({ status: 'archived' }).map((s) => s.id)).toEqual([
      's-archived',
    ]);
  });

  it('archive → unarchive round-trips through update(status)', () => {
    store.create(createInput('s-1'));
    store.update('s-1', { status: 'archived' });
    expect(store.get('s-1')!.status).toBe('archived');
    expect(store.list().map((s) => s.id)).toEqual([]);

    store.update('s-1', { status: 'active' });
    expect(store.get('s-1')!.status).toBe('active');
    expect(store.list().map((s) => s.id)).toEqual(['s-1']);
  });

  // ─── Plan 549 Track A: archived_at / archived_path columns ───

  it('create round-trips archivedAt and archivedPath', () => {
    const session = store.create(
      createInput('s-549-1', {
        archivedAt: 1726656000000,
        archivedPath: 'archived/2026-09-18/rollout-stamp-s-549-1.jsonl',
      }),
    );
    expect(session.archivedAt).toBe(1726656000000);
    expect(session.archivedPath).toBe(
      'archived/2026-09-18/rollout-stamp-s-549-1.jsonl',
    );

    const fetched = store.get('s-549-1')!;
    expect(fetched.archivedAt).toBe(1726656000000);
    expect(fetched.archivedPath).toBe(
      'archived/2026-09-18/rollout-stamp-s-549-1.jsonl',
    );
  });

  it('defaults archivedAt and archivedPath to null on create', () => {
    const session = store.create(createInput('s-549-2'));
    expect(session.archivedAt).toBeNull();
    expect(session.archivedPath).toBeNull();
  });

  it('update can set, overwrite, and clear archive metadata', () => {
    store.create(createInput('s-549-3'));

    store.update('s-549-3', {
      archivedAt: 1000,
      archivedPath: 'archived/2026-09-18/foo.jsonl',
    });
    let s = store.get('s-549-3')!;
    expect(s.archivedAt).toBe(1000);
    expect(s.archivedPath).toBe('archived/2026-09-18/foo.jsonl');

    store.update('s-549-3', { archivedAt: null, archivedPath: null });
    s = store.get('s-549-3')!;
    expect(s.archivedAt).toBeNull();
    expect(s.archivedPath).toBeNull();
  });

  it('list with status: "archived" returns only archived rows', () => {
    store.create(createInput('a'));
    store.create(createInput('b'));
    store.update('b', { status: 'archived' });

    const archived = store.list({ status: 'archived' }).map((s) => s.id);
    expect(archived).toEqual(['b']);
  });

  it('migration id=26 is idempotent (PRAGMA table_info guard)', () => {
    const m = SessionStore.migrations.find((x) => x.id === 26)!;
    expect(() => m.up(db)).not.toThrow();
    expect(() => m.up(db)).not.toThrow();
  });

  // ─── Plan 582 (G4): recency is separate from updated_at ───

  describe('recency_at (Plan 582 G4)', () => {
    it('create seeds recency_at from updated_at and leaves last_turn_started_at null', () => {
      const at = Date.UTC(2026, 7, 6, 12, 0, 0);
      const s = store.create(createInput('s-1', { updatedAt: at }));
      expect(s.recencyAt).toBe(at);
      expect(s.lastTurnStartedAt).toBeNull();
    });

    it('create honours an explicit recencyAt', () => {
      const s = store.create(createInput('s-1', { recencyAt: 42, lastTurnStartedAt: 41 }));
      expect(s.recencyAt).toBe(42);
      expect(s.lastTurnStartedAt).toBe(41);
    });

    it('update() bumps updated_at but leaves recency_at alone', () => {
      const at = Date.UTC(2026, 7, 6, 12, 0, 0);
      const s = store.create(createInput('s-1', { updatedAt: at }));
      // A rename is a housekeeping write. If it moved recency, the sidebar
      // would reorder every time the user tidies up.
      store.update('s-1', { title: 'renamed' });

      const after = store.get('s-1')!;
      expect(after.recencyAt).toBe(at);
      expect(after.updatedAt).toBeGreaterThanOrEqual(after.recencyAt);
    });

    it('update({ recencyAt }) moves recency without touching lastTurnStartedAt', () => {
      store.create(createInput('s-1'));
      store.update('s-1', { recencyAt: 9999 });
      expect(store.get('s-1')!.recencyAt).toBe(9999);
      expect(store.get('s-1')!.lastTurnStartedAt).toBeNull();
    });

    it('ARCHIVING DOES NOT REORDER THE SIDEBAR', () => {
      // This is the whole point of G4. Two sessions created an hour apart;
      // archiving the OLDER one used to float it to the top of the list.
      const older = Date.UTC(2026, 7, 6, 10, 0, 0);
      const newer = Date.UTC(2026, 7, 6, 11, 0, 0);
      store.create(createInput('old', { updatedAt: older, recencyAt: older }));
      store.create(createInput('new', { updatedAt: newer, recencyAt: newer }));

      expect(store.list().map((s) => s.id)).toEqual(['new', 'old']);

      // Exactly what the archive handler does: status + archive metadata,
      // no recencyAt in the patch.
      store.update('old', {
        status: 'archived',
        archivedAt: Date.UTC(2026, 7, 6, 12, 0, 0),
        archivedPath: 'archived/2026-08-06/old',
      });

      // Still ordered by when each was last USED, and `old` is out of the
      // active list entirely rather than hoisted to the top of it.
      expect(store.list().map((s) => s.id)).toEqual(['new']);
      expect(store.get('old')!.recencyAt).toBe(older);
    });

    it('list() breaks same-recency ties on id DESC, deterministically', () => {
      const at = Date.UTC(2026, 7, 6, 12, 0, 0);
      store.create(createInput('a', { updatedAt: at, recencyAt: at }));
      store.create(createInput('b', { updatedAt: at, recencyAt: at }));
      store.create(createInput('c', { updatedAt: at, recencyAt: at }));
      expect(store.list().map((s) => s.id)).toEqual(['c', 'b', 'a']);
      // Repeated reads must agree — an unstable ORDER BY silently reshuffles
      // the sidebar between renders.
      expect(store.list().map((s) => s.id)).toEqual(['c', 'b', 'a']);
    });

    it('list({ workingDirectory }) keeps the recency order inside the filter', () => {
      const at = Date.UTC(2026, 7, 6, 12, 0, 0);
      store.create(createInput('x1', { workingDirectory: 'E:/a', updatedAt: at, recencyAt: at }));
      store.create(createInput('x2', { workingDirectory: 'E:/a', updatedAt: at + 5, recencyAt: at + 5 }));
      store.create(createInput('y1', { workingDirectory: 'E:/b', updatedAt: at + 9, recencyAt: at + 9 }));
      expect(store.list({ workingDirectory: 'E:/a' }).map((s) => s.id)).toEqual(['x2', 'x1']);
    });

    it('migration 34 backfills pre-existing rows from updated_at', () => {
      // Build a database that predates the migration, then apply it.
      const fresh = new Database(path.join(tempDir, 'legacy.db')) as unknown as SqliteDatabase;
      try {
        for (const m of SessionStore.migrations) {
          if (m.id === 34) break;
          m.up(fresh);
        }
        fresh
          .prepare(
            `INSERT INTO sessions (id, title, working_directory, project_name, status,
               model, provider_id, mode, permission_mode, agent_type, agent_name,
               extensions, created_at, updated_at)
             VALUES ('legacy', 'Old', '', '', 'active', '', 'env', 'code', 'default',
               'main', '', '{}', 1000, 5000)`,
          )
          .run();

        const m = SessionStore.migrations.find((x) => x.id === 34)!;
        m.up(fresh);

        const row = fresh.prepare('SELECT recency_at, last_turn_started_at FROM sessions WHERE id = ?')
          .get('legacy') as { recency_at: number | null; last_turn_started_at: number | null };
        expect(row.recency_at).toBe(5000);
        expect(row.last_turn_started_at).toBeNull();
      } finally {
        fresh.close();
      }
    });

    it('migration 34 is idempotent and swaps the ordering index', () => {
      const m = SessionStore.migrations.find((x) => x.id === 34)!;
      expect(() => m.up(db)).not.toThrow();
      expect(() => m.up(db)).not.toThrow();

      const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions'")
        .all() as Array<{ name: string }>).map((r) => r.name);
      expect(names).toContain('idx_sessions_recency');
      // The old updated_at-only index would let SQLite satisfy an
      // `ORDER BY recency_at` plan with a sort on every list call.
      expect(names).not.toContain('idx_sessions_updated');
    });
  });

  describe('session metadata & unread state (migration 67)', () => {
    it('persists runStatus, source, environment, unreadAt and supports filtering', () => {
      store.create(createInput('s-desk', {
        runStatus: 'done',
        source: 'desktop',
        environment: 'local',
        unreadAt: 1000,
      }));
      store.create(createInput('s-wt', {
        workingDirectory: '/tmp/worktrees/repo-1',
        runStatus: 'error',
        source: 'cli',
        environment: 'worktree',
        unreadAt: 2000,
      }));
      store.create(createInput('cron:daily', {
        runStatus: 'draft',
      }));

      expect(store.get('cron:daily')!.source).toBe('automations');
      expect(store.get('s-wt')!.environment).toBe('worktree');

      expect(store.list({ runStatus: ['error'] }).map((s) => s.id)).toEqual(['s-wt']);
      expect(store.list({ source: ['automations'] }).map((s) => s.id)).toEqual(['cron:daily']);
      expect(store.list({ environment: ['worktree'] }).map((s) => s.id)).toEqual(['s-wt']);
      expect(store.list({ unreadOnly: true }).map((s) => s.id).sort()).toEqual(['s-desk', 's-wt']);
    });

    it('markRead and markAllRead clear unreadAt without moving recencyAt', () => {
      store.create(createInput('u-1', { recencyAt: 111, unreadAt: 500 }));
      store.create(createInput('u-2', { recencyAt: 222, unreadAt: 600 }));
      store.create(createInput('u-3', { recencyAt: 333, unreadAt: 700 }));

      expect(store.markRead('u-1')).toBe(true);
      expect(store.markRead('u-1')).toBe(false);
      expect(store.get('u-1')!.unreadAt).toBeNull();
      expect(store.get('u-1')!.recencyAt).toBe(111);

      expect(store.markAllRead()).toBe(2);
      expect(store.markAllRead()).toBe(0);
      expect(store.get('u-2')!.unreadAt).toBeNull();
      expect(store.get('u-3')!.unreadAt).toBeNull();
      expect(store.get('u-2')!.recencyAt).toBe(222);
    });

    it('migration 67 is idempotent', () => {
      const m = SessionStore.migrations.find((x) => x.id === 67)!;
      expect(() => m.up(db)).not.toThrow();
      expect(() => m.up(db)).not.toThrow();
    });

    it('SessionStore constructor repairs missing metadata columns when migration 67 was skipped', () => {
      const pre67Db = new Database(':memory:') as unknown as SqliteDatabase;
      for (const m of SessionStore.migrations) {
        if (m.id < 67) m.up(pre67Db);
      }
      const repairedStore = new SessionStore(pre67Db);
      const created = repairedStore.create(createInput('repaired-1', { unreadAt: 1234 }));
      expect(created.id).toBe('repaired-1');
      expect(created.unreadAt).toBe(1234);
      expect(repairedStore.markRead('repaired-1')).toBe(true);
      expect(repairedStore.get('repaired-1')!.unreadAt).toBeNull();
      (pre67Db as unknown as InstanceType<typeof Database>).close();
    });

    it('softDeleteAll and hardDeleteAll clear sessions as requested', () => {
      store.create(createInput('d-active', { status: 'active' }));
      store.create(createInput('d-arch', { status: 'archived' }));

      expect(store.softDeleteAll(false)).toBe(1);
      expect(store.get('d-active')!.status).toBe('deleted');
      expect(store.get('d-arch')!.status).toBe('archived');

      expect(store.softDeleteAll(true)).toBe(1);
      expect(store.get('d-arch')!.status).toBe('deleted');

      const removed = store.hardDeleteAll();
      expect(removed.sort()).toEqual(['d-active', 'd-arch']);
      expect(store.list({ includeDeleted: true, includeArchived: true })).toHaveLength(0);
    });
  });
});

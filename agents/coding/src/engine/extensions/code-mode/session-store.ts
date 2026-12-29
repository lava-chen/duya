export interface CodeModeStoreFilePort {
  ensureDirectory(sessionId: string): Promise<void>;
  append(sessionId: string, chunk: Uint8Array): Promise<void>;
  size(sessionId: string): Promise<number>;
  read(sessionId: string, offset: number, length: number): Promise<Uint8Array>;
  truncate(sessionId: string, size: number): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
}

export interface StoredRecord {
  readonly key: string;
  readonly turnId: string;
  readonly value: unknown;
  readonly desc?: string;
  readonly updatedAtMs: number;
}

export interface CreateCodeModeSessionStoreOptions {
  readonly files: CodeModeStoreFilePort;
  readonly now?: () => number;
}

export interface CodeModeSessionStore {
  set(
    sessionId: string,
    turnId: string,
    key: string,
    value: unknown,
    desc?: string,
  ): Promise<StoredRecord>;
  get(sessionId: string, key: string): Promise<StoredRecord | undefined>;
  list(sessionId: string): Promise<StoredRecord[]>;
  rebuildForLiveTurns(
    sessionId: string,
    liveTurnIds: ReadonlySet<string> | ReadonlyArray<string>,
  ): Promise<void>;
}

interface IndexEntry {
  readonly offset: number;
  readonly length: number;
  readonly turnId: string;
  readonly desc?: string;
  readonly updatedAtMs: number;
}

interface SessionState {
  fileBytes: number;
  latest: Map<string, IndexEntry>;
  entries: Array<{ key: string; entry: IndexEntry }>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isStoredRecord(value: unknown): value is StoredRecord {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.key === "string" &&
    typeof obj.turnId === "string" &&
    typeof obj.updatedAtMs === "number" &&
    (obj.desc === undefined || typeof obj.desc === "string")
  );
}

/**
 * Append-only JSONL offset-indexed session store for Code Mode values.
 * Keeps an exact byte-offset index per session, verifies file size before
 * every append, rolls back failed appends, and serializes mutations per session.
 */
export function createCodeModeSessionStore(
  options: CreateCodeModeSessionStoreOptions,
): CodeModeSessionStore {
  const { files } = options;
  const now = options.now ?? Date.now;
  const sessions = new Map<string, SessionState>();
  const locks = new Map<string, Promise<void>>();

  function getOrCreateSession(sessionId: string): SessionState {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        fileBytes: 0,
        latest: new Map(),
        entries: [],
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    locks.set(sessionId, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(sessionId) === tail) {
        locks.delete(sessionId);
      }
    }
  }

  async function readRecordAt(sessionId: string, entry: IndexEntry): Promise<StoredRecord> {
    const raw = await files.read(sessionId, entry.offset, entry.length);
    const parsed: unknown = JSON.parse(textDecoder.decode(raw));
    if (!isStoredRecord(parsed)) {
      throw new Error(`Corrupt Code Mode session store record for session "${sessionId}" at offset ${entry.offset}`);
    }
    return parsed;
  }

  return {
    async set(sessionId, turnId, key, value, desc) {
      return withSessionLock(sessionId, async () => {
        const session = getOrCreateSession(sessionId);
        await files.ensureDirectory(sessionId);
        const actualSize = await files.size(sessionId);
        if (actualSize !== session.fileBytes) {
          throw new Error(
            `Code Mode session store size mismatch for "${sessionId}": expected ${session.fileBytes} bytes, found ${actualSize}`,
          );
        }

        const record: StoredRecord = {
          key,
          turnId,
          value,
          ...(desc !== undefined ? { desc } : {}),
          updatedAtMs: now(),
        };
        const encoded = textEncoder.encode(`${JSON.stringify(record)}\n`);
        const offset = session.fileBytes;

        try {
          await files.append(sessionId, encoded);
        } catch (err) {
          // Restore the committed boundary so partial writes cannot shift future offsets.
          await files.truncate(sessionId, offset).catch(() => {});
          throw err;
        }

        const entry: IndexEntry = {
          offset,
          length: encoded.byteLength,
          turnId,
          ...(desc !== undefined ? { desc } : {}),
          updatedAtMs: record.updatedAtMs,
        };
        session.fileBytes = offset + encoded.byteLength;
        session.entries.push({ key, entry });
        session.latest.set(key, entry);
        return record;
      });
    },

    async get(sessionId, key) {
      return withSessionLock(sessionId, async () => {
        const session = sessions.get(sessionId);
        if (!session) return undefined;
        const entry = session.latest.get(key);
        if (!entry) return undefined;
        return readRecordAt(sessionId, entry);
      });
    },

    async list(sessionId) {
      return withSessionLock(sessionId, async () => {
        const session = sessions.get(sessionId);
        if (!session) return [];
        const records: StoredRecord[] = [];
        for (const entry of session.latest.values()) {
          records.push(await readRecordAt(sessionId, entry));
        }
        return records;
      });
    },

    async rebuildForLiveTurns(sessionId, liveTurnIds) {
      return withSessionLock(sessionId, async () => {
        const session = sessions.get(sessionId);
        if (!session) return;
        const liveSet = liveTurnIds instanceof Set ? liveTurnIds : new Set(liveTurnIds);

        const keptEntries = session.entries.filter(({ entry }) => liveSet.has(entry.turnId));
        if (keptEntries.length === 0) {
          await files.removeSession(sessionId);
          sessions.set(sessionId, { fileBytes: 0, latest: new Map(), entries: [] });
          return;
        }

        // Read every live chunk before truncating so a read error leaves the file intact.
        const chunks: Array<{ key: string; entry: IndexEntry; raw: Uint8Array }> = [];
        let totalBytes = 0;
        for (const item of keptEntries) {
          const raw = await files.read(sessionId, item.entry.offset, item.entry.length);
          chunks.push({ key: item.key, entry: item.entry, raw });
          totalBytes += raw.byteLength;
        }

        const combined = new Uint8Array(totalBytes);
        const rebuiltEntries: Array<{ key: string; entry: IndexEntry }> = [];
        const rebuiltLatest = new Map<string, IndexEntry>();
        let cursor = 0;
        for (const chunk of chunks) {
          combined.set(chunk.raw, cursor);
          const nextEntry: IndexEntry = {
            ...chunk.entry,
            offset: cursor,
            length: chunk.raw.byteLength,
          };
          rebuiltEntries.push({ key: chunk.key, entry: nextEntry });
          rebuiltLatest.set(chunk.key, nextEntry);
          cursor += chunk.raw.byteLength;
        }

        await files.ensureDirectory(sessionId);
        await files.truncate(sessionId, 0);
        try {
          await files.append(sessionId, combined);
        } catch (err) {
          await files.truncate(sessionId, 0).catch(() => {});
          sessions.set(sessionId, { fileBytes: 0, latest: new Map(), entries: [] });
          throw err;
        }

        sessions.set(sessionId, {
          fileBytes: totalBytes,
          latest: rebuiltLatest,
          entries: rebuiltEntries,
        });
      });
    },
  };
}

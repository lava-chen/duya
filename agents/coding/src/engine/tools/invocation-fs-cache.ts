export interface InvocationFsBackend<
  TStat = unknown,
  TRealpath = string,
  TFileContent = string | Uint8Array,
> {
  stat(path: string): Promise<TStat>;
  lstat(path: string): Promise<TStat>;
  realpath(path: string): Promise<TRealpath>;
  readFile(path: string, encoding?: string): Promise<TFileContent>;
}

export interface InvocationFsCache<
  TStat = unknown,
  TRealpath = string,
  TFileContent = string | Uint8Array,
> {
  withScopedFs<T>(fn: (fs: InvocationFsBackend<TStat, TRealpath, TFileContent>) => Promise<T>): Promise<T>;
  invalidate(): void;
  runProcessExecution<T>(fn: () => Promise<T>): Promise<T>;
  getEpoch(): number;
  getActiveProcessExecutions(): number;
}

/**
 * Provide isolated per-invocation read caching with shared invalidation and
 * complete cache bypass while any subprocess execution is in flight.
 */
export function createInvocationFsCache<
  TStat = unknown,
  TRealpath = string,
  TFileContent = string | Uint8Array,
>(
  backend: InvocationFsBackend<TStat, TRealpath, TFileContent>,
): InvocationFsCache<TStat, TRealpath, TFileContent> {
  let epoch = 0;
  let activeProcessExecutions = 0;
  const activeScopes = new Set<Map<string, Promise<unknown>>>();

  const invalidate = (): void => {
    epoch += 1;
    for (const entries of activeScopes) {
      entries.clear();
    }
  };

  const cachedCall = <T>(
    entries: Map<string, Promise<unknown>>,
    key: string,
    load: () => Promise<T>,
  ): Promise<T> => {
    // Subprocesses can mutate arbitrary paths outside tracked write/mkdir hooks.
    if (activeProcessExecutions > 0) {
      return load();
    }
    const existing = entries.get(key);
    if (existing) {
      return existing as Promise<T>;
    }
    const callEpoch = epoch;
    const pending = load().catch((err: unknown) => {
      // Only evict the failing entry if no invalidation has replaced it.
      if (callEpoch === epoch && entries.get(key) === pending) {
        entries.delete(key);
      }
      throw err;
    });
    // Store immediately so concurrent identical reads in the same scope deduplicate.
    entries.set(key, pending);
    return pending;
  };

  return {
    async withScopedFs<T>(
      fn: (fs: InvocationFsBackend<TStat, TRealpath, TFileContent>) => Promise<T>,
    ): Promise<T> {
      const entries = new Map<string, Promise<unknown>>();
      activeScopes.add(entries);

      const scoped: InvocationFsBackend<TStat, TRealpath, TFileContent> = {
        stat: (path) => cachedCall(entries, `stat:\0${path}`, () => backend.stat(path)),
        lstat: (path) => cachedCall(entries, `lstat:\0${path}`, () => backend.lstat(path)),
        realpath: (path) => cachedCall(entries, `realpath:\0${path}`, () => backend.realpath(path)),
        readFile: (path, encoding) => {
          const key = encoding === undefined
            ? `readFile:\0${path}`
            : `readFile:${encoding}\0${path}`;
          return cachedCall(entries, key, () => backend.readFile(path, encoding));
        },
      };

      try {
        return await fn(scoped);
      } finally {
        entries.clear();
        activeScopes.delete(entries);
      }
    },

    invalidate,

    async runProcessExecution<T>(fn: () => Promise<T>): Promise<T> {
      activeProcessExecutions += 1;
      try {
        return await fn();
      } finally {
        activeProcessExecutions -= 1;
        // Clear pre-command snapshots when the last active subprocess completes.
        if (activeProcessExecutions === 0) {
          invalidate();
        }
      }
    },

    getEpoch: () => epoch,
    getActiveProcessExecutions: () => activeProcessExecutions,
  };
}

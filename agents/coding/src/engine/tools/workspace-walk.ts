import type { JsonValue } from "@duya-ai/protocol";
import type { ToolInvokeContext } from "../shared.js";
import { subcallKey } from "./invoke-key.js";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "target", ".next"]);
const PAGE_SIZE = 512;
const MAX_CALLS = 800;
const MAX_DIRECTORIES = 4096;
const MAX_WALK_CONCURRENCY = 12;
const SEARCH_MS = 8000;

export type WorkspaceKernel = Pick<ToolInvokeContext["kernel"], "invoke">;
export type WorkspaceWalkOptions = { signal?: AbortSignal; idempotencyKey?: string; onStart?: (id: string) => void; defaultRoot?: string };
export type WalkReason = "scan_budget" | "unreadable" | "directory_budget" |
  "directory_changed" | "directory_unverified" | "unrepresentable_names";
type ScanInvoke = ReturnType<typeof createWorkspaceScan>;

export class WorkspaceScanBudget extends Error {
  constructor() { super("scan_budget"); }
}

export function workspaceErrorCode(error: unknown): string | undefined {
  const info = error as {code?: string; kernelError?: {code?: string}} | undefined;
  return info?.code ?? info?.kernelError?.code;
}

export function rethrowWorkspaceControl(error: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (["CANCELLED", "LEASE_EXPIRED", "STALE_EPOCH", "ACTOR_TERMINATED", "QUOTA_EXCEEDED"].includes(workspaceErrorCode(error) ?? "")) throw error;
}

export const SEARCH_PATH_DESCRIPTION =
  "Omit for the current workspace, pass a workspace-relative path (e.g. src/lib), or use an absolute authorized path. Parent segments (..) are not supported.";

export function validateWorkspaceSearchPath(input: unknown, defaultRoot = "/workspace"): string {
  const path = input === undefined ? defaultRoot : input;
  const valid = (value: unknown): value is string => typeof value === "string" &&
    value.length > 0 && value.length <= 1024 && !value.includes("\0") && !value.split("/").includes("..");
  const error = "Use a workspace-relative or absolute authorized path, without parent (..) segments";
  if (!valid(path)) throw new Error(error);
  if (path.startsWith("/")) return path.replace(/\/+$/, "") || "/";
  // The base comes from the actor's workspace, never the host process CWD.
  // Kernel /fs independently enforces grants, mount boundaries and link handling.
  if (!valid(defaultRoot) || !defaultRoot.startsWith("/") || path.includes("\\") || /^[a-zA-Z]:/.test(path)) {
    throw new Error(error);
  }
  const base = defaultRoot.replace(/\/+$/, "");
  const suffix = path.split("/").filter(part => part !== "." && part !== "").join("/");
  const absolute = (suffix ? `${base}/${suffix}` : base) || "/";
  if (absolute.length > 1024) throw new Error(error);
  return absolute;
}

export function createWorkspaceScan(kernel: WorkspaceKernel, opts: WorkspaceWalkOptions, overBudget = () => false) {
  const started = performance.now();
  let calls = 0;
  return async (action: "readdir" | "read", args: Record<string, JsonValue>): Promise<Record<string, unknown>> => {
    opts.signal?.throwIfAborted();
    if (calls >= MAX_CALLS || performance.now() - started >= SEARCH_MS || overBudget()) throw new WorkspaceScanBudget();
    calls++;
    const reply = await kernel.invoke("/fs", action, args, {
      signal: opts.signal, onStart: opts.onStart,
      ...(opts.idempotencyKey ? { idempotencyKey: subcallKey(opts.idempotencyKey, action, args) } : {}),
    });
    opts.signal?.throwIfAborted();
    const value = reply.output;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid filesystem search response");
    return value;
  };
}

/** Walk actual Kernel directory pages; no host filesystem or symlink traversal. */
export async function walkWorkspaceFiles(root: string, invoke: ScanInvoke, config: {
  signal?: AbortSignal;
  visit: (path: string, relative: string, name: string, parent: string) => Promise<void> | void;
  shouldStop: () => boolean;
  onPartial: (why: WalkReason) => void;
  onRootError?: (err: unknown) => Promise<void>;
  canDescend?: (relative: string, name: string, parent: string) => boolean;
}): Promise<void> {
  type DirEntry = { path: string; relative: string };
  type FileItem = { path: string; relative: string; name: string; parent: string };
  type DirResult = {
    files: FileItem[];
    subdirs: DirEntry[];
    partials: WalkReason[];
    rootError?: unknown;
    fatalError?: unknown;
  };

  let level: DirEntry[] = [{ path: root, relative: "" }];
  let totalDirs = 1;
  let isRootLevel = true;

  const readDirPages = async (dir: DirEntry, isRoot: boolean, isStopped: () => boolean): Promise<DirResult> => {
    const files: FileItem[] = [];
    const subdirs: DirEntry[] = [];
    const partials: WalkReason[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let version: string | undefined;

    do {
      if (isStopped()) break;
      let page: Record<string, unknown>;
      try {
        page = await invoke("readdir", {
          path: dir.path,
          limit: PAGE_SIZE,
          scan: true,
          ...(cursor ? { cursor, ...(version ? { scan_version: version } : {}) } : {}),
        });
      } catch (err) {
        try {
          rethrowWorkspaceControl(err, config.signal);
        } catch (controlErr) {
          return { files, subdirs, partials, fatalError: controlErr };
        }
        if (err instanceof WorkspaceScanBudget || err instanceof TypeError) {
          return { files, subdirs, partials, fatalError: err };
        }
        if (workspaceErrorCode(err) === "VERSION_CONFLICT") {
          partials.push("directory_changed");
          break;
        }
        if (isRoot && !cursor) {
          return { files, subdirs, partials, rootError: err };
        }
        partials.push("unreadable");
        break;
      }

      if (!Array.isArray(page.entries) || page.entries.length > PAGE_SIZE) {
        return { files, subdirs, partials, fatalError: new TypeError("Invalid filesystem directory page") };
      }
      const stamp = typeof page.scan_version === "string" && page.scan_version ? page.scan_version : undefined;
      if (cursor && version && stamp !== version) {
        partials.push("directory_changed");
        break;
      }
      if (!cursor) version = stamp;
      if (!version && (cursor || page.next_cursor != null)) partials.push("directory_unverified");
      if (page.scan_limited === true) partials.push("directory_budget");
      if (typeof page.skipped_names === "number" && page.skipped_names > 0) partials.push("unrepresentable_names");

      for (const entry of page.entries) {
        if (isStopped()) break;
        try {
          config.signal?.throwIfAborted();
        } catch (abortErr) {
          return { files, subdirs, partials, fatalError: abortErr };
        }
        const name: unknown = entry?.name;
        if (typeof name !== "string" || !name || name === "." || name === ".." || /[\/\0]/.test(name)) {
          partials.push("unreadable");
          continue;
        }
        const path = `${dir.path === "/" ? "" : dir.path}/${name}`;
        const relative = dir.relative ? `${dir.relative}/${name}` : name;
        if (entry.kind === "dir" && !IGNORED_DIRS.has(name) && (config.canDescend?.(relative, name, dir.relative) ?? true)) {
          subdirs.push({ path, relative });
        } else if (entry.kind === "file") {
          files.push({ path, relative, name, parent: dir.relative });
        } else if (entry.kind !== "dir" && entry.kind !== "other") {
          partials.push("unreadable");
        }
      }

      if (page.next_cursor == null) break;
      if (typeof page.next_cursor !== "string" || !page.next_cursor || seen.has(page.next_cursor)) {
        return { files, subdirs, partials, fatalError: new TypeError("Invalid filesystem directory cursor") };
      }
      cursor = page.next_cursor;
      seen.add(cursor);
    } while (!isStopped());

    return { files, subdirs, partials };
  };

  try {
    while (level.length > 0 && !config.shouldStop()) {
      const batch = level;
      const nextLevel: DirEntry[] = [];
      let localStop = false;
      const isStopped = () => localStop || config.shouldStop();

      const resolvers: Array<(res: DirResult) => void> = new Array(batch.length);
      const promises: Array<Promise<DirResult>> = batch.map(
        (_, i) => new Promise<DirResult>((resolve) => { resolvers[i] = resolve; }),
      );

      let cursorIdx = 0;
      const rootFlag = isRootLevel;
      const workers = Array.from({ length: Math.min(MAX_WALK_CONCURRENCY, batch.length) }, async () => {
        while (!isStopped()) {
          const idx = cursorIdx++;
          if (idx >= batch.length) return;
          const res = await readDirPages(batch[idx]!, rootFlag && idx === 0, isStopped);
          resolvers[idx]!(res);
        }
      });

      try {
        for (let i = 0; i < batch.length && !config.shouldStop(); i++) {
          const res = await promises[i]!;
          if (config.shouldStop()) break;
          if (res.fatalError !== undefined) throw res.fatalError;
          if (res.rootError !== undefined) {
            if (!config.onRootError) throw res.rootError;
            await config.onRootError(res.rootError);
            continue;
          }
          for (const reason of res.partials) config.onPartial(reason);
          for (const sub of res.subdirs) {
            if (totalDirs >= MAX_DIRECTORIES) config.onPartial("directory_budget");
            else {
              totalDirs++;
              nextLevel.push(sub);
            }
          }
          for (const file of res.files) {
            if (config.shouldStop()) break;
            config.signal?.throwIfAborted();
            await config.visit(file.path, file.relative, file.name, file.parent);
          }
        }
      } finally {
        localStop = true;
        await Promise.allSettled(workers);
      }

      level = nextLevel;
      isRootLevel = false;
    }
  } catch (err) {
    rethrowWorkspaceControl(err, config.signal);
    if (!(err instanceof WorkspaceScanBudget)) throw err;
    config.onPartial("scan_budget");
  }
}

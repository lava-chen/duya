import type { JsonValue } from "@duya-ai/protocol";
import type { ToolInvokeContext } from "../shared.js";
import { subcallKey } from "./invoke-key.js";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "target", ".next"]);
const PAGE_SIZE = 512;
const MAX_CALLS = 800;
const MAX_DIRECTORIES = 4096;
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
  const directories = [{path:root,relative:""}];
  try {
    for (let i = 0; i < directories.length && !config.shouldStop(); i++) {
      const dir = directories[i]!;
      const seen = new Set<string>();
      let cursor: string | undefined, version: string | undefined;
      do {
        let page: Record<string, unknown>;
        try {
          page = await invoke("readdir", {path:dir.path,limit:PAGE_SIZE,scan:true,
            ...(cursor ? {cursor,...(version ? {scan_version:version} : {})} : {})});
        } catch (err) {
          rethrowWorkspaceControl(err, config.signal);
          if (err instanceof WorkspaceScanBudget || err instanceof TypeError) throw err;
          if (workspaceErrorCode(err) === "VERSION_CONFLICT") {
            config.onPartial("directory_changed");
            break;
          }
          if (i === 0 && !cursor) {
            if (!config.onRootError) throw err;
            await config.onRootError(err);
          } else config.onPartial("unreadable");
          break;
        }
        if (!Array.isArray(page.entries) || page.entries.length > PAGE_SIZE) throw new TypeError("Invalid filesystem directory page");
        const stamp = typeof page.scan_version === "string" && page.scan_version ? page.scan_version : undefined;
        if (cursor && version && stamp !== version) {
          config.onPartial("directory_changed");
          break;
        }
        if (!cursor) version = stamp;
        if (!version && (cursor || page.next_cursor != null)) config.onPartial("directory_unverified");
        if (page.scan_limited === true) config.onPartial("directory_budget");
        if (typeof page.skipped_names === "number" && page.skipped_names > 0) config.onPartial("unrepresentable_names");
        for (const entry of page.entries) {
          if (config.shouldStop()) break;
          config.signal?.throwIfAborted();
          const name: unknown = entry?.name;
          if (typeof name !== "string" || !name || name === "." || name === ".." || /[\/\0]/.test(name)) {
            config.onPartial("unreadable"); continue;
          }
          const path = `${dir.path === "/" ? "" : dir.path}/${name}`;
          const relative = dir.relative ? `${dir.relative}/${name}` : name;
          if (entry.kind === "dir" && !IGNORED_DIRS.has(name) && (config.canDescend?.(relative,name,dir.relative) ?? true)) {
            if (directories.length >= MAX_DIRECTORIES) config.onPartial("directory_budget");
            else directories.push({path,relative});
          } else if (entry.kind === "file") await config.visit(path,relative,name,dir.relative);
          else if (entry.kind !== "dir" && entry.kind !== "other") config.onPartial("unreadable");
        }
        if (page.next_cursor == null) break;
        if (typeof page.next_cursor !== "string" || !page.next_cursor || seen.has(page.next_cursor)) {
          throw new TypeError("Invalid filesystem directory cursor");
        }
        cursor = page.next_cursor;
        seen.add(cursor);
      } while (!config.shouldStop());
    }
  } catch (err) {
    rethrowWorkspaceControl(err, config.signal);
    if (!(err instanceof WorkspaceScanBudget)) throw err;
    config.onPartial("scan_budget");
  }
}

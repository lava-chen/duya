import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MEMORY_PREFIX, MEMORY_RESOURCE, startMemoryProvider, type MemorySession,
} from "@duya/agent-dreaming/provider";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import { MemoryStore } from "@duya/agent-dreaming/store";
import type { LocalHostHandle } from "@duya/client/host";
import type { GrantSpec } from "@duya/protocol";
import type { PresentedHost } from "../../agent-session.js";
import type { CliDistributionContext } from "../../distribution.js";

const READ_ACTIONS = ["wiki", "page", "note", "startup"];
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const MEMORY_SCOPE_METADATA = "duya_memory_scope";

export type HostMemoryProject = {
  workspace: string;
  directory: string;
  database: string;
  scope: Extract<MemoryScope, { kind: "project" }>;
};

function privateOwner(stats: { uid: number; mode: number }): boolean {
  return process.getuid !== undefined && stats.uid === process.getuid() && (stats.mode & 0o077) === 0;
}

/** The policy lives under the host data directory, never in the checkout. */
export async function loadHostMemoryProject(dataDir: string, project: string, cwd: string, initialize = false): Promise<HostMemoryProject> {
  if (!IDENTIFIER.test(project)) throw new Error("Invalid memory project identifier.");
  const data = await realpath(dataDir);
  const file = await open(path.join(data, "memory-projects.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
  let config: unknown;
  try {
    const stats = await file.stat();
    if (!stats.isFile() || !privateOwner(stats) || stats.size > 64 * 1024) {
      throw new Error("Memory project policy requires an owner-only regular file up to 64 KiB.");
    }
    const buffer = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 64 * 1024) throw new Error("Memory project policy exceeds 64 KiB.");
    config = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await file.close();
  }
  if (!config || typeof config !== "object" || !("projects" in config) || !Array.isArray(config.projects)) {
    throw new Error("Expected a memory project policy with a projects array.");
  }
  const rows = config.projects.filter((row): row is { id: string; owner: string; workspace: string } =>
    !!row && typeof row === "object" && row.id === project);
  const row = rows.length === 1 ? rows[0] : undefined;
  if (!row || typeof row.owner !== "string" || !IDENTIFIER.test(row.owner) ||
      typeof row.workspace !== "string" || !path.isAbsolute(row.workspace)) {
    throw new Error("Memory project is not uniquely authorized by host policy.");
  }
  const workspace = await realpath(row.workspace);
  if (workspace !== await realpath(cwd) || !(await lstat(workspace)).isDirectory()) {
    throw new Error("Memory project is not authorized for this workspace.");
  }
  const directory = path.join(data, "memory");
  const relative = path.relative(workspace, directory);
  if (relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("The host memory directory must be outside the authorized workspace.");
  }
  // Historic Coding actors have no Dreaming project tag. A canonical workspace
  // must map to exactly one owner/project before it can authorize those actors.
  for (const other of config.projects) {
    if (other === row || !other || typeof other.workspace !== "string" || !path.isAbsolute(other.workspace)) continue;
    const otherWorkspace = await realpath(other.workspace).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (otherWorkspace === workspace) throw new Error("Memory workspace belongs to more than one project policy.");
  }
  if (initialize) await mkdir(directory, { recursive: true, mode: 0o700 });
  const dirStats = await lstat(directory);
  if (!dirStats.isDirectory() || !privateOwner(dirStats)) {
    throw new Error("Memory database directory requires mode 0700 and cannot be a symlink.");
  }
  const database = path.join(directory, project + ".sqlite");
  if (initialize) {
    const created = await open(database, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await created?.close();
  }
  const dbStats = await lstat(database);
  if (!dbStats.isFile() || !privateOwner(dbStats)) throw new Error("Memory database requires an owner-only regular file.");
  // SQLite can open these along with the main file. Reject unexpected aliases before doing so.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = await lstat(database + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (sidecar && (!sidecar.isFile() || sidecar.uid !== process.getuid?.())) {
      throw new Error("Memory database sidecar is not an owner-controlled regular file.");
    }
  }
  return { workspace, directory, database, scope: { kind: "project", owner: row.owner, project } };
}

export function openHostMemoryStore(project: HostMemoryProject) {
  return new MemoryStore(project.database, scopedStoreId(project.scope), {
    directory: path.join(project.directory, project.scope.project), projectId: project.scope.project,
  });
}

const readGrant: GrantSpec = {
  resource_pattern: MEMORY_RESOURCE,
  actions: READ_ACTIONS,
  policy: "allow",
  expires_at_ms: null,
  constraints: {
    path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
  },
};

/**
 * Lease the existing UDS provider on a fresh foreground Coding session only.
 * The registry rejects overlapping providers; a conflict never evicts a mount.
 */
export async function withHostMemoryProject<T>(
  host: LocalHostHandle,
  presented: PresentedHost,
  distribution: Pick<CliDistributionContext, "defaultHarnessName" | "defaultProtocol">,
  project: HostMemoryProject,
  run: (boundHost: PresentedHost) => Promise<T>,
): Promise<T> {
  const store = openHostMemoryStore(project);
  const bindings = new Map<string, MemorySession>();
  let socketDir: string | undefined;
  let provider: Awaited<ReturnType<typeof startMemoryProvider>> | undefined;
  let registered = false;
  let created = false;
  let pendingDispose: Promise<void> | undefined;
  const close = () => pendingDispose ??= (async () => {
    bindings.clear();
    try {
      if (registered) await host.client.resources.unregisterProvider(MEMORY_PREFIX);
    } finally {
      try {
        await provider?.close();
      } finally {
        try { if (socketDir) await rm(socketDir, { recursive: true, force: true }); }
        finally { store.close(); }
      }
    }
  })();
  try {
    socketDir = await mkdtemp(path.join(tmpdir(), "duya-mem-"));
    const socketPath = path.join(socketDir, "p.sock");
    provider = await startMemoryProvider(socketPath, bindings);
    await host.client.resources.registerProvider({
      prefix: MEMORY_PREFIX, endpoint: { type: "unix_socket", path: socketPath },
      descriptors: provider.descriptors.filter(d => READ_ACTIONS.includes(d.action)),
    });
    registered = true;
    const boundHost: PresentedHost = {
      ...presented,
      sessions: {
        ...presented.sessions,
        createSession: async input => {
          if (created || input.harnessSpec.type !== "template" ||
              input.harnessSpec.name !== distribution.defaultHarnessName ||
              input.protocol !== distribution.defaultProtocol ||
              input.environment?.environment.kind !== "local" ||
              input.environment.workspace.cwd !== project.workspace ||
              input.environment.workspace.roots.length !== 1 ||
              input.environment.workspace.roots[0]?.path !== project.workspace) {
            throw new Error("Memory Project only supports the authorized fresh, local Coding workspace.");
          }
          created = true;
          const startup = store.readStartupSummary();
          const spawned = await presented.sessions.createSession({
            ...input,
            metadata: { ...input.metadata, [MEMORY_SCOPE_METADATA]: store.projectId },
            // Foreground reader: allow project files and configured inference, not
            // process, MCP, sub-Actor delegation, or unrelated service grants.
            grants: [
              ...(input.grants ?? []).filter(grant => grant.resource_pattern === "/models/*"),
              {
                ...readGrant, resource_pattern: "/fs", actions: ["read", "stat", "readdir"],
              },
              readGrant,
            ],
            mounts: [{ virtual_path: "/workspace", host_path: project.workspace, mode: "read_only" }],
            environment: {
              ...input.environment,
              profile: "read_only",
              workspace: {
                ...input.environment.workspace,
                roots: [{ path: project.workspace, mode: "read_only" }],
              },
              overrides: {
                ...input.environment.overrides,
                deny_read: [
                  ...input.environment.overrides.deny_read,
                  project.directory, path.dirname(project.directory), socketDir!,
                ],
              },
            },
          });
          bindings.set(spawned.actor_id, { store, scope: project.scope, version: startup.version, startup });
          return spawned;
        },
      },
    };
    const stop = (signal: NodeJS.Signals) => {
      void close().catch(error => process.stderr.write(`Memory provider shutdown: ${String(error)}\n`))
        .finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
    };
    const interrupt = () => stop("SIGINT");
    const terminate = () => stop("SIGTERM");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    try { return await run(boundHost); }
    finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    }
  } finally { await close(); }
}

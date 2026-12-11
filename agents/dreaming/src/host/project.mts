import { constants, openSync, closeSync, fstatSync, readSync } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { digest } from "../model.mts";
import { parseAutoDreamPolicy, type AutoDreamPolicy } from "../auto/policy.mts";
import { scopedStoreId, type MemoryScope } from "../governance/scope.mts";
import { MemoryStore } from "../store.mts";
import type { ActorRecord } from "@duya-ai/protocol";
import type { MemoryBindingRequest } from "../binding-registry.mts";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const MEMORY_SCOPE_METADATA = "duya_memory_scope";

export type HostMemoryProject = {
  workspace: string;
  directory: string;
  database: string;
  scope: Extract<MemoryScope, { kind: "project" }>;
  automatic?: { policy: AutoDreamPolicy; current: () => boolean };
  contribution?: { allows(harness: string, actorId: string): boolean };
};

function parseContribution(value: unknown) {
  if (value === undefined) return { harnesses: new Set<string>(), excluded: new Set<string>() };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid memory contribution policy.");
  const config = value as Record<string, unknown>;
  if (Object.keys(config).some(key => key !== "harnesses" && key !== "excluded_sessions")) {
    throw new Error("Unknown memory contribution policy field.");
  }
  const ids = (input: unknown, limit: number) => {
    if (input === undefined) return new Set<string>();
    if (!Array.isArray(input) || input.length > limit ||
        input.some(id => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id))) {
      throw new Error("Invalid memory contribution identifiers.");
    }
    return new Set<string>(input);
  };
  return { harnesses: ids(config.harnesses, 64), excluded: ids(config.excluded_sessions, 4096) };
}

function privateOwner(stats: { uid: number; mode: number }): boolean {
  return process.getuid !== undefined && stats.uid === process.getuid() && (stats.mode & 0o077) === 0;
}

function readProjectPolicy(data: string) {
  const fd = openSync(path.join(data, "memory-projects.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || !privateOwner(stats) || stats.size > 64 * 1024) {
      throw new Error("Memory project policy requires an owner-only regular file up to 64 KiB.");
    }
    const buffer = Buffer.alloc(64 * 1024 + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length > 64 * 1024) throw new Error("Memory project policy exceeds 64 KiB.");
    const bytes = buffer.subarray(0, length).toString("utf8");
    const config: unknown = JSON.parse(bytes);
    if (!config || typeof config !== "object" || !("projects" in config) || !Array.isArray(config.projects)) {
      throw new Error("Expected a memory project policy with a projects array.");
    }
    return { projects: config.projects, digest: digest(bytes) };
  } finally {
    closeSync(fd);
  }
}

export async function findHostMemoryProject(dataDir: string, cwd: string) {
  try {
    const data = await realpath(dataDir);
    const workspace = await realpath(cwd);
    for (const row of readProjectPolicy(data).projects) {
      if (typeof row?.id !== "string" || typeof row.workspace !== "string" || !path.isAbsolute(row.workspace)) continue;
      if (await realpath(row.workspace).catch(() => undefined) === workspace) {
        return await loadHostMemoryProject(data, row.id, workspace);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

type HostMemoryActor = Pick<ActorRecord, "harness_spec" | "environment" | "metadata" | "mounts">;

/** Resolve an Actor against current Host policy. The caller must also authorize its Harness. */
export async function authorizeHostMemoryActorProject(dataDir: string,
  actor: HostMemoryActor, authorizeHarness: (actor: HostMemoryActor) => boolean): Promise<HostMemoryProject | undefined> {
  if (!authorizeHarness(actor)) return;
  const environment = actor.environment;
  if (!environment || environment.environment.kind !== "local" || environment.profile === "host" ||
      environment.workspace.roots.length !== 1 || environment.workspace.roots[0]?.path !== environment.workspace.cwd) return;
  const project = await findHostMemoryProject(dataDir, environment.workspace.cwd);
  if (!project || !project.automatic?.current() || environment.workspace.cwd !== project.workspace ||
      actor.mounts.some(mount => mount.virtual_path === "/workspace" && mount.host_path !== project.workspace)) return;
  const metadata = actor.metadata && typeof actor.metadata === "object" && !Array.isArray(actor.metadata) ? actor.metadata : undefined;
  const recordedScope = metadata?.[MEMORY_SCOPE_METADATA];
  if (recordedScope !== undefined && recordedScope !== scopedStoreId(project.scope)) return;
  return project;
}

/** The policy lives under the host data directory, never in the checkout. */
export async function loadHostMemoryProject(dataDir: string, project: string, cwd: string, initialize = false): Promise<HostMemoryProject> {
  if (!IDENTIFIER.test(project)) throw new Error("Invalid memory project identifier.");
  const data = await realpath(dataDir);
  const config = readProjectPolicy(data);
  const rows = config.projects.filter((row): row is { id: string; owner: string; workspace: string; auto_dream?: unknown; memory_contribution?: unknown } =>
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
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
  };
  if (within(workspace, directory) || within(directory, workspace)) {
    throw new Error("The host memory directory must not overlap the authorized workspace.");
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
  if (!dbStats.isFile() || !privateOwner(dbStats) || dbStats.nlink !== 1) {
    throw new Error("Memory database requires an owner-only regular file without hard links.");
  }
  // SQLite can open these along with the main file. Reject unexpected aliases before doing so.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = await lstat(database + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (sidecar && (!sidecar.isFile() || sidecar.uid !== process.getuid?.() || sidecar.nlink !== 1)) {
      throw new Error("Memory database sidecar is not an owner-controlled regular file.");
    }
  }
  const { harnesses, excluded } = parseContribution(row.memory_contribution);
  const current = () => {
    try { return readProjectPolicy(data).digest === config.digest; }
    catch { return false; }
  };
  return {
    workspace, directory, database, scope: { kind: "project", owner: row.owner, project },
    automatic: { policy: parseAutoDreamPolicy(row.auto_dream), current },
    contribution: { allows: (harness, actorId) => current() && harnesses.has(harness) && !excluded.has(actorId) },
  };
}

export function openHostMemoryStore(project: HostMemoryProject) {
  return new MemoryStore(project.database, scopedStoreId(project.scope), {
    directory: path.join(project.directory, project.scope.project), projectId: project.scope.project,
  });
}

/** A binding remains usable only while the project policy that authorized it is current. */
export function hostProjectMemoryBinding(project: HostMemoryProject, store: MemoryStore,
  options: Pick<MemoryBindingRequest, "bindingId" | "scopeId" | "actions" | "readEvidence">): MemoryBindingRequest {
  if (store.projectId !== scopedStoreId(project.scope)) throw new Error("Memory project store does not match its scope");
  return { ...options, scope: project.scope, store, isAuthorized: () => project.automatic?.current() === true };
}


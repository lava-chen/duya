import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startMemoryProvider, type MemorySession } from "@duya/agent-dreaming/provider";
import { MEMORY_SCOPE_METADATA, openHostMemoryStore, type HostMemoryProject } from "@duya/agent-dreaming/host-project";
import type { LocalHostHandle } from "@duya/client/host";
import type { GrantSpec } from "@duya-ai/protocol";
import type { PresentedHost } from "../../agent-session.js";
import type { CliDistributionContext } from "../../distribution.js";

export { MEMORY_SCOPE_METADATA, authorizeHostMemoryActorProject, findHostMemoryProject, hostProjectMemoryBinding,
  loadHostMemoryProject, openHostMemoryStore } from "@duya/agent-dreaming/host-project";
export type { HostMemoryProject } from "@duya/agent-dreaming/host-project";

const READ_ACTIONS = ["wiki", "page", "note", "startup"];

const readGrant = (resource: string): GrantSpec => ({
  resource_pattern: resource,
  actions: READ_ACTIONS,
  policy: "allow",
  expires_at_ms: null,
  constraints: {
    path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
  },
});

/** Each invocation owns its endpoint and cannot unmount another client's reader. */
export async function withHostMemoryProject<T>(
  host: LocalHostHandle,
  presented: PresentedHost,
  distribution: Pick<CliDistributionContext, "defaultHarnessName" | "defaultProtocol">,
  project: HostMemoryProject,
  run: (boundHost: PresentedHost) => Promise<T>,
): Promise<T> {
  const store = openHostMemoryStore(project);
  const prefix = "/ext/memory-" + randomUUID().replaceAll("-", "") + "/";
  const resource = prefix + "project";
  const grant = readGrant(resource);
  const bindings = new Map<string, MemorySession>();
  let socketDir: string | undefined;
  let provider: Awaited<ReturnType<typeof startMemoryProvider>> | undefined;
  let registered = false;
  let pendingDispose: Promise<void> | undefined;
  const close = () => pendingDispose ??= (async () => {
    bindings.clear();
    try {
      if (registered) await host.client.resources.unregisterProvider(prefix);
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
    provider = await startMemoryProvider(socketPath, bindings, resource);
    await host.client.resources.registerProvider({
      prefix, disconnect_with_owner: true, endpoint: { type: "unix_socket", path: socketPath },
      descriptors: provider.descriptors.filter(d => READ_ACTIONS.includes(d.action)),
    });
    registered = true;
    const boundHost: PresentedHost = {
      ...presented,
      sessions: {
        ...presented.sessions,
        createSession: async input => {
          if (input.harnessSpec.type !== "template" ||
              input.harnessSpec.name !== distribution.defaultHarnessName ||
              input.protocol !== distribution.defaultProtocol ||
              input.environment?.environment.kind !== "local" ||
              input.environment.workspace.cwd !== project.workspace ||
              input.environment.workspace.roots.length !== 1 ||
              input.environment.workspace.roots[0]?.path !== project.workspace) {
            throw new Error("Memory Project only supports the authorized fresh, local Coding workspace.");
          }
          const startup = store.readStartupSummary();
          const spawned = await presented.sessions.createSession({
            ...input,
            metadata: { ...input.metadata, [MEMORY_SCOPE_METADATA]: store.projectId },
            // Foreground reader: allow project files and configured inference, not
            // process, MCP, sub-Actor delegation, or unrelated service grants.
            grants: [
              ...(input.grants ?? []).filter(grant => grant.resource_pattern === "/models/*"),
              {
                ...grant, resource_pattern: "/fs", actions: ["read", "stat", "readdir"],
              },
              grant,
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

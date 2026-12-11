import path from "node:path";
import manifest from "@duya/agent-dreaming/duya-plugin.json" with { type: "json" };
import { resolveIsolatedCodingSpec } from "@duya/agent-coding/isolation";
import { startMemoryHostService } from "@duya/agent-dreaming/host-service";
import { createMemoryContractSession } from "@duya/agent-dreaming/host-session";
import { toKernelContractSlots } from "@duya/plugin";
import { MEMORY_SCOPE_METADATA, hostProjectMemoryBinding, openHostMemoryStore, type HostMemoryProject } from "@duya/agent-dreaming/host-project";
import type { LocalHostHandle } from "@duya/client/host";
import type { GrantSpec, JsonValue } from "@duya-ai/protocol";
import type { PresentedHost } from "../../agent-session.js";
import type { CliDistributionContext } from "../../distribution.js";

export { MEMORY_SCOPE_METADATA, authorizeHostMemoryActorProject, findHostMemoryProject, hostProjectMemoryBinding,
  loadHostMemoryProject, openHostMemoryStore } from "@duya/agent-dreaming/host-project";
export type { HostMemoryProject } from "@duya/agent-dreaming/host-project";

const READ_ACTIONS = new Set(["wiki", "page", "note", "startup"] as const);
const filesystemGrant: GrantSpec = {
  resource_pattern: "/fs", actions: ["read", "stat", "readdir"], policy: "allow", expires_at_ms: null,
  constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
};

/** Pilot composition: use the same trusted Contract path as other Harnesses. */
export async function withHostMemoryProject<T>(
  host: LocalHostHandle,
  presented: PresentedHost,
  distribution: Pick<CliDistributionContext, "defaultHarnessName" | "defaultProtocol" | "bindingPlan">,
  project: HostMemoryProject,
  providerEnabled: () => boolean,
  run: (boundHost: PresentedHost) => Promise<T>,
): Promise<T> {
  const consumer = Object.values(distribution.bindingPlan.consumers).find(plan =>
    plan.harnessName === distribution.defaultHarnessName);
  const selected = consumer && Object.values(consumer.slots).filter(slot =>
    slot.kind === "resource" && slot.resolvedCapability === "duya.memory.read/v1");
  const offer = selected?.length === 1 ? selected[0] : undefined;
  // The composition root has one actual service factory. A different resolved
  // provider must not be silently mapped to this store.
  if (!providerEnabled() || !consumer || !offer || offer.providerPluginId !== manifest.id) {
    throw new Error("The selected Memory Provider has no active local runtime for this session.");
  }
  const selection = { providerPluginId: offer.providerPluginId,
    slots: toKernelContractSlots(distribution.bindingPlan, consumer.consumerPluginId) };
  if (distribution.defaultProtocol !== "duya.coding/v1") throw new Error("This Harness has no protected local executable.");
  const spec = resolveIsolatedCodingSpec();
  const store = openHostMemoryStore(project);
  let storeClosed = false;
  const closeStore = async () => { if (!storeClosed) { store.close(); storeClosed = true; } };
  let service: Awaited<ReturnType<typeof startMemoryHostService>> | undefined;
  let closeSession: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try { await closeSession?.(); }
    finally { if (service) await service.close(); else await closeStore(); }
  })();
  try {
    // The provider socket must not be reachable through any workspace root.
    service = await startMemoryHostService({

      registerProvider: input => host.client.resources.registerProvider(input),
      unregisterProvider: prefix => host.client.resources.unregisterProvider(prefix),
      startServices: async () => async () => {},
      closeStores: closeStore,
    });
    const activeService = service;
    const boundHost: PresentedHost = {
      ...presented,
      sessions: {
        ...presented.sessions,
        createSession: async input => {
          if (!providerEnabled() || closeSession || input.harnessSpec.type !== "template" ||
              input.harnessSpec.name !== distribution.defaultHarnessName ||
              input.protocol !== distribution.defaultProtocol ||
              input.environment?.environment.kind !== "local" ||
              input.environment.workspace.cwd !== project.workspace ||
              input.environment.workspace.roots.length !== 1 ||
              input.environment.workspace.roots[0]?.path !== project.workspace) {
            throw new Error("Memory Project only supports the authorized fresh, local Coding workspace.");
          }
          const protectedPaths = [project.directory, path.dirname(project.directory), activeService.socketDirectory];
          const environment = { ...input.environment, profile: "read_only" as const,
            workspace: { ...input.environment.workspace, roots: [{ path: project.workspace, mode: "read_only" as const }] },
            overrides: { ...input.environment.overrides,
              deny_read: [...input.environment.overrides.deny_read, ...protectedPaths] } };
          const binding = hostProjectMemoryBinding(project, store, {
            bindingId: "project", scopeId: project.scope.project, actions: READ_ACTIONS,
          });
          const session = await createMemoryContractSession({
            registry: activeService.bindings, resource: activeService.resource, selection,
            environment, protectedPaths, spec,
            grants: [...(input.grants ?? []).filter(grant => grant.resource_pattern === "/models/*"), filesystemGrant],
            bindings: [{ ...binding, isAuthorized: () => providerEnabled() && binding.isAuthorized?.() === true }],
            register: (name, executable, contractSlots) => host.client.harnesses.register(name, executable, { contractSlots }),
            unregister: name => host.client.harnesses.unregister(name),
            kill: actorId => host.client.actors.kill(actorId),
            spawn: (name, grants, receipt) => presented.sessions.createSession({
              ...input, harnessSpec: { type: "template", name }, grants, environment,
              metadata: { ...input.metadata, [MEMORY_SCOPE_METADATA]: store.projectId,
                duya_memory_session: JSON.parse(JSON.stringify(receipt)) as JsonValue },
              mounts: [{ virtual_path: "/workspace", host_path: project.workspace, mode: "read_only" }],
            }),
          });
          closeSession = async () => {
            // This CLI pilot owns a one-shot actor template, not a resident service.
            // Close its actor before unregistering the only entrypoint for it.
            activeService.bindings.unbind(session.actor.actor_id);
            try { await host.client.actors.kill(session.actor.actor_id, "one-shot memory session closed"); }
            finally { await session.close(); }
          };
          return session.actor;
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

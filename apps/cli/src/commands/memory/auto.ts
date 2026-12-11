import { readFileSync } from "node:fs";
import { checkAutoDream, type AutoDreamHost } from "@duya/agent-dreaming/auto-scheduler";
import { destinationApproval, parseAutoDreamPolicy } from "@duya/agent-dreaming/auto-policy";
import type { MemoryStore } from "@duya/agent-dreaming/store";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { ActorRecord } from "@duya-ai/protocol";
import { collectCodingEvidence, matchesCodingWorkspace } from "./coding-export.js";
import { findHostMemoryProject, loadHostMemoryProject, openHostMemoryStore, type HostMemoryProject } from "./host-project.js";
import { mountApprovedDreamModel, resolveDreamModel } from "./model-route.js";

const actorPageSize = 100;
const maxActorPages = 10;
async function recentActors(client: KernelClient) {
  const result: ActorRecord[] = [];
  let cursor: { before_created_at_ms?: number; before_actor_id?: string } = {};
  for (let page = 0; page < maxActorPages; page++) {
    const { actors } = await client.actors.list({ ...cursor, limit: actorPageSize });
    result.push(...actors);
    const last = actors.at(-1);
    if (!last || actors.length < actorPageSize) break;
    cursor = { before_created_at_ms: last.created_at_ms, before_actor_id: last.actor_id };
  }
  return result;
}

async function autoDreamHost(client: KernelClient, dataDir: string, socket: string, project: HostMemoryProject, store: MemoryStore,
  pluginActive: () => boolean, reflectionTemplate?: string) {
  // The provider and cancellation lifetimes are tied to this controller's own connection.
  const health = await client.health();
  const supported = health.capabilities?.includes("connection-scoped-providers-v1");
  let route: Awaited<ReturnType<typeof resolveDreamModel>>;
  const canContribute = (id: string) => pluginActive() && project.contribution?.allows("duya-coding", id) === true;
  return {
    client, socket,
    policyCurrent: () => pluginActive() && (project.automatic?.current() ?? false),
    async model(id) {
      if (!supported || process.platform !== "linux") return;
      route = await resolveDreamModel(client, dataDir, id);
      return route;
    },
    async foregroundBusy() {
      // Scope this gate to the whole Kernel, including other workspaces and model aliases.
      const [running, starting] = await Promise.all([
        client.actors.list({ status: "ACTIVE", limit: actorPageSize }),
        client.actors.list({ status: "STARTING", limit: actorPageSize }),
      ]);
      return [running, starting].some(({ actors }) => actors.length === actorPageSize || actors.some(actor =>
        // Reflection jobs share the managed service's serial queue.
        !(actor.metadata && typeof actor.metadata === "object" && !Array.isArray(actor.metadata) &&
          actor.metadata.protocol === "duya.dreaming.reflect/v1")));
    },
    async export(after, idle, now) {
      const eligible = (await recentActors(client)).filter(actor => canContribute(actor.actor_id) &&
        (actor.status === "PARKED" || actor.status === "TERMINATED") &&
        actor.parent_actor_id === null && actor.fork_source === null && now - actor.updated_at_ms >= idle &&
        matchesCodingWorkspace(actor, actor.actor_id, project, store.projectId));
      const cutoffs = [];
      const sessions: Awaited<ReturnType<typeof collectCodingEvidence>>["evidence"]["sessions"] = [];
      // Examine new sessions first. A consumed session can still have new turns
      // after resuming, so it remains eligible for a bounded follow-up scan.
      eligible.sort((a, b) => Number(after.has(a.actor_id)) - Number(after.has(b.actor_id)) ||
        a.updated_at_ms - b.updated_at_ms || a.actor_id.localeCompare(b.actor_id));
      const format = "duya.dreaming.coding-export/v1";
      const evidence = { format, project_id: store.projectId, sessions };
      let bytes = 0;
      for (const actor of eligible.slice(0, 30)) {
        const item = await collectCodingEvidence(client.actors, project, store.projectId, [actor.actor_id], {
          after, minIdleMs: idle, now, authorize: canContribute,
        });
        if (!item.cutoffs.length) continue;
        bytes += Buffer.byteLength(JSON.stringify(item.evidence.sessions[0]));
        if (bytes > 2 * 1024 * 1024 - 4096 || cutoffs.length === 10) break;
        cutoffs.push(...item.cutoffs);
        sessions.push(...item.evidence.sessions);
      }
      return { evidence, cutoffs };
    },
    async cleanup(expired) {
      // In the spawn/ledger gap the durable correlation identifies the orphan.
      const actor = expired.actor_id ? (await client.actors.get(expired.actor_id)).actor :
        (await recentActors(client)).find(row => row.root_correlation_id === expired.run_key);
      if (actor && actor.root_correlation_id === expired.run_key &&
          actor.harness_spec.type === "template" && actor.harness_spec.name.startsWith("duya-reflect-") &&
          !["FAILED", "TERMINATED"].includes(actor.status)) {
        await client.actors.kill(actor.actor_id, "automatic reflection lease expired");
      }
    },
    async mountModel(lease, authorized) {
      if (!route || !authorized()) throw new Error("Automatic reflection model authorization changed");
      return mountApprovedDreamModel(client, dataDir, lease.key, route, authorized);
    },
    bundle: () => readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/reflect-worker-bundle")), "utf8"),
    reflectionTemplate,
  } satisfies AutoDreamHost;
}

export async function runHostAutoDream(client: KernelClient, dataDir: string, socket: string,
  project: HostMemoryProject, store: MemoryStore, options: { run: boolean; explicit?: boolean; signal?: AbortSignal;
    pluginActive: () => boolean; reflectionTemplate?: string }) {
  const policy = project.automatic?.policy ?? parseAutoDreamPolicy(undefined);
  if (!options.pluginActive() || !store.autoDream.enabled(policy)) return { decision: "skip", reason: "disabled" } as const;
  if (!options.explicit && Date.now() < store.autoDream.status(Date.now(), policy).next_check_ms) {
    return { decision: "skip", reason: "scan_cooldown" } as const;
  }
  const host = await autoDreamHost(client, dataDir, socket, project, store, options.pluginActive, options.reflectionTemplate);
  return checkAutoDream(store, policy, host, options);
}

export async function previewDreamDestination(client: KernelClient, dataDir: string, project: HostMemoryProject, store: MemoryStore) {
  const profile = project.automatic?.policy.profile;
  const route = profile && await resolveDreamModel(client, dataDir, profile);
  if (!route) throw new Error("Configure an explicit auto_dream.model_profile in the host policy");
  return { ...route.destination, available: route.available, destination_approval: destinationApproval(store.projectId, route.destination) };
}

export function startAutoDreamChecks(
  host: { client: KernelClient; dataDir: string; socketPath: string }, cwd: string, notify: (message: string) => void,
  pluginActive: () => boolean, reflectionTemplate?: string,
) {
  const stop = new AbortController();
  let job: Promise<void> | undefined;
  let projectId: string | undefined;
  const trigger = () => {
    if (stop.signal.aborted || job || !pluginActive()) return;
    job = (async () => {
      const project = projectId ? await loadHostMemoryProject(host.dataDir, projectId, cwd) :
        await findHostMemoryProject(host.dataDir, cwd);
      if (!project || stop.signal.aborted) return;
      projectId = project.scope.project;
      const store = openHostMemoryStore(project);
      try {
        const result = await runHostAutoDream(host.client, host.dataDir, host.socketPath, project, store,
          { run: true, signal: stop.signal, pluginActive, reflectionTemplate });
        if (result.decision === "completed" && result.candidate_id) {
          notify(`[memory] Project ${projectId} has a new candidate. Run duya memory --project ${projectId} review ${result.candidate_id}.`);
        }
      } finally { store.close(); }
    })().catch(() => {
      // The ledger keeps run outcomes. Background checks never write to the foreground model or stdout.
    }).finally(() => { job = undefined; });
  };
  const initial = setTimeout(trigger, 250);
  const idle = setInterval(trigger, 60_000);
  initial.unref();
  idle.unref();
  return {
    trigger,
    async close() {
      clearTimeout(initial);
      clearInterval(idle);
      stop.abort();
      await job;
    },
  };
}

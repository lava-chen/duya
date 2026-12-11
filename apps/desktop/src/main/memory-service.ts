import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import manifest from "@duya/agent-dreaming/duya-plugin.json";
import codingManifest from "@duya/agent-coding/duya-plugin.json";
import { isolatedCodingSpec } from "@duya/agent-coding/isolation";
import { createMemoryContractSession } from "@duya/agent-dreaming/host-session";
import { startMemoryHostService } from "@duya/agent-dreaming/host-service";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import { InfrastructureServices } from "@duya/plugin/node";
import { buildAgentSessionGrants, parsePluginManifest, resolveContractBindings, toKernelContractSlots } from "@duya/plugin";
import type { CreateSessionInput } from "@duya/plugin/session";
import { ensureLocalHost, resolveDreamModel, mountApprovedDreamModel, type LocalHostHandle } from "@duya/client/host";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { JsonValue } from "@duya-ai/protocol";
import type { createKernelHost } from "./kernel-host";

import { codingEvidenceProjection } from "@duya/agent-coding/session-evidence";
import { memoryEvidence, type Admission } from "./memory-evidence";
import { checkAutoDream } from "@duya/agent-dreaming/auto-scheduler";
import { destinationApproval, parseAutoDreamPolicy } from "@duya/agent-dreaming/auto-policy";
import { reflectionModelPrefix } from "@duya/agent-dreaming/reflect-runtime";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const workspaceId = (path: string) => createHash("sha256").update(path).digest("hex");
const inside = (root: string, path: string) => {
  const tail = relative(root, path);
  return !tail || (tail !== ".." && !tail.startsWith(".." + sep) && !isAbsolute(tail));
};

function readPreferences(data: string) {
  let fd: number;
  try { fd = openSync(join(data, "plugins.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
      throw new Error("Plugin authorization must be an owner-only local file.");
    }
    return record(JSON.parse(readFileSync(fd, "utf8")));
  } finally { closeSync(fd); }
}
const disabled = (config: Record<string, unknown>) => Array.isArray(config.disabled) ? config.disabled : [];
const settings = (config: Record<string, unknown>, id: string) => record(record(config.settings)[id]);
const memoryAuth = (config: Record<string, unknown>, id: string) => record(record(settings(config, id).value).memory);
const actions = new Set(["startup", "wiki", "page", "note"] as const);

function privateDirectory(path: string) {
  mkdirSync(path, { mode: 0o700 });
  return path;
}
function requirePrivate(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || (!directory && stat.nlink !== 1) ||
      !process.getuid || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error("Memory storage must be a private local directory and use owner-only files.");
  }
}
function createPrivateDirectory(path: string) {
  try { privateDirectory(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  requirePrivate(path, true);
}

export function desktopPluginServices(kernel: ReturnType<typeof createKernelHost>) {
  const providerManifest = parsePluginManifest(manifest);
  const consumer = parsePluginManifest(codingManifest);
  // The composition root supplies only trusted isolated executables it knows how to start.
  const adapters = new Map([[consumer.agent!.harnessName!, consumer]]);
  let host: LocalHostHandle | undefined;
  let pendingHost: Promise<LocalHostHandle> | undefined;
  let infrastructure: InfrastructureServices | undefined;
  let running: Awaited<ReturnType<typeof startMemoryHostService>> | undefined;
  const openStores = new Map<string, MemoryStore>();
  const ownedTemplates = new Set<string>();
  const launches = new Map<string, Promise<{ actor_id: string; status: import("@duya-ai/protocol").ActorStatus; cp_seq: number }>>();
  let latestError: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let generation = 0;
  let firstAuthorizedRevision = 0;
  const data = () => kernel.localPluginDataDir();
  const root = () => join(data(), "dm");
  const owner = () => "local-owner";
  const workspaceScope = (workspace: string): MemoryScope => ({ kind: "workspace", owner: owner(), workspace: workspaceId(workspace) });
  const userScope = (): MemoryScope => ({ kind: "user", owner: owner() });
  function store(scope: MemoryScope) {
    const id = scopedStoreId(scope);
    let current = openStores.get(id);
    if (current) return current;
    createPrivateDirectory(root());
    const db = join(root(), id + ".sqlite");
    try { closeSync(openSync(db, "wx", 0o600)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    requirePrivate(db, false);
    for (const extension of ["-wal", "-shm", "-journal"]) {
      try { requirePrivate(db + extension, false); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    current = new MemoryStore(db, id);
    openStores.set(id, current);
    return current;
  }
  const config = () => readPreferences(data());
  const active = () => !disabled(config()).includes(providerManifest.id);
  const projection = new Map([[consumer.id, codingEvidenceProjection]]);
  const admissionDirectory = () => join(root(), "sessions");
  function evidence() {
    createPrivateDirectory(root());
    createPrivateDirectory(admissionDirectory());
    return memoryEvidence(admissionDirectory(), row => {
      const prefs = config(), selection = memoryAuth(prefs, row.harness);
      let canonical: string;
      try { canonical = realpathSync(row.workspace); } catch { return false; }
      return !disabled(prefs).some(id => id === providerManifest.id || id === row.harness) &&
        settings(prefs, row.harness).revision === row.revision && selection.enabled === true &&
        selection.providerId === providerManifest.id && selection.contribute === true && selection.workspace === row.workspace &&
        canonical === row.workspace;
    }, projection);
  }
  const reflection = (prefs = config()) => record(record(settings(prefs, providerManifest.id).value).reflection);
  function policy(scopeId: string, prefs = config()) {
    const opts = reflection(prefs);
    return parseAutoDreamPolicy({
      enabled: opts.automatic === true, model_profile: opts.modelProfile || undefined,
      min_idle_hours: 1 / 60, min_new_sessions: 1, min_interval_hours: opts.intervalHours ?? 24,
      egress_policy: "approved_destination", destination_approval: record(opts.destinations)[scopeId],
    });
  }
  let autoJob: Promise<void> | undefined;
  let autoStop = new AbortController();
  let autoTimer: NodeJS.Timeout | undefined;
  async function runScope(next: LocalHostHandle, path: string, scope: MemoryScope, explicit = false) {
    const source = evidence();
    const current = store(scope);
    const prefs = config();
    const selected = policy(current.projectId, prefs);
    const used = new Set<Admission>();
    const hostPolicy = () => active() && !autoStop.signal.aborted &&
      settings(config(), providerManifest.id).revision === settings(prefs, providerManifest.id).revision &&
      [...used].every(row => source.current(row));
    if (!source.sources(path).length) return;
    if (!explicit && (!selected.enabled || Date.now() < current.autoDream.status(Date.now(), selected).next_check_ms)) return;
    const health = await next.client.health();
    let route: Awaited<ReturnType<typeof resolveDreamModel>>;
    return checkAutoDream(current, selected, {
      client: next.client, socket: kernel.localSocketPath(), policyCurrent: hostPolicy,
      async model(id) {
        if (!health.capabilities?.includes("connection-scoped-providers-v1")) return;
        route = await resolveDreamModel(next.client, data(), id);
        return route;
      },
      async foregroundBusy() {
        const rows = await Promise.all(["ACTIVE", "STARTING"].map(status =>
          next.client.actors.list({ status: status as "ACTIVE" | "STARTING", limit: 100 })));
        return rows.some(({ actors }) => actors.length >= 100 || actors.some(actor =>
          record(actor.metadata).protocol !== "duya.dreaming.reflect/v1"));
      },
      export: (after, idle, now) => source.export(next.client.actors, path, current.projectId, after, idle, now, used),
      async cleanup({ actor_id, run_key }) {
        const direct = actor_id ? (await next.client.actors.get(actor_id)).actor : undefined;
        const actor = direct ?? (await next.client.actors.list({limit: 100})).actors.find(row => row.root_correlation_id === run_key);
        if (!actor) return;
        if (actor.root_correlation_id !== run_key || actor.harness_spec.type !== "template" ||
            !actor.harness_spec.name.startsWith("duya-reflect-")) throw new Error("Reflection recovery could not verify the job identity.");
        if (!["FAILED", "TERMINATED"].includes(actor.status)) await next.client.actors.kill(actor.actor_id, "expired reflection lease");
      },
      mountModel(lease, authorized) {
        if (!route) throw new Error("Reflection model is unavailable.");
        return mountApprovedDreamModel(next.client, data(), reflectionModelPrefix(lease.key), route, authorized);
      },
      bundle: () => readFileSync(join(__dirname, "reflect-worker.mjs"), "utf8"),
      program: nodeExecutable(), retryWaitingMs: 30_000,
    }, { run: true, explicit, signal: autoStop.signal });
  }
  function runBackground() {
    if (autoJob) return;
    autoJob = (async () => {
      if (!active() || reflection().automatic !== true || autoStop.signal.aborted) return;
      const scopes = [...operatorScopes(true).values()].filter(scope => scope.path);
      if (!scopes.length) return;
      const { host: next } = await ensure();
      let failed = false;
      for (const { path, scope } of scopes) {
        try { await runScope(next, path!, scope); } catch { failed = true; }
      }
      latestError = failed ? "Background reflection could not complete; see task status." : undefined;
    })().catch(() => { latestError = "Background reflection could not complete; see task status."; })
      .finally(() => { autoJob = undefined; });
  }

  const releaseStores = () => { for (const store of openStores.values()) store.close(); openStores.clear(); };
  async function ensure() {
    if (!active()) throw new Error("The selected memory provider is disabled.");
    if (process.platform !== "linux") throw new Error("Desktop memory requires a supported isolated Harness runtime.");
    if (!pendingHost) {
      const attempt = generation;
      pendingHost = (async () => {
        const endpoint = await kernel.getEndpoint();
        if (!endpoint.localConnectorHost) throw new Error("Memory requires a verified local Kernel.");
        const next = await ensureLocalHost({ dataDir: data(), socketPath: kernel.localSocketPath(),
          profiles: [], ephemeral: true, allowStdioMcp: false });
        if (generation !== attempt) { await next.dispose(); throw new Error("Memory host restarted."); }
        host = next;
        infrastructure = new InfrastructureServices(new Map([[providerManifest.id, async signal => {
          createPrivateDirectory(root());
          const service = await startMemoryHostService({
            // This stable root is excluded from all admitted sessions, including when the socket changes.
            socketRoot: root(),
            registerProvider: input => next.client.resources.registerProvider(input),
            unregisterProvider: value => next.client.resources.unregisterProvider(value),
            startServices: async () => async () => {},
            signal,
          });
          running = service;
          return { async close() {
            await service.close();
            running = undefined;
            releaseStores();
          } };
        }]]));
        timer = setInterval(() => {
          try {
            if (!active()) { firstAuthorizedRevision++; const job = autoJob; void Promise.resolve(job).then(() => infrastructure?.reconcile([])).catch(() => {
              latestError = "Could not stop the memory provider.";
            }); }
          } catch { firstAuthorizedRevision++; void Promise.resolve(autoJob).then(() => infrastructure?.reconcile([])).catch(() => {}); }
        }, 700);
        timer.unref();
        return next;
      })().catch(error => { pendingHost = undefined; throw error; });
    }
    const next = await pendingHost;
    if (!infrastructure || !active()) throw new Error("The selected memory provider is disabled.");
    try { await infrastructure.reconcile([providerManifest.id]); latestError = undefined; }
    catch (error) { latestError = "Could not start the protected memory provider."; throw error; }
    if (!running) throw new Error("Memory provider unavailable.");
    return { host: next, provider: running };
  }

  function nodeExecutable() {
    for (const base of (process.env.PATH ?? "").split(":").filter(isAbsolute)) {
      try {
        const program = realpathSync(join(base, "node"));
        if (lstatSync(program).isFile()) return program;
      } catch { /* Try the next trusted application path. */ }
    }
    throw new Error("An installed Node runtime is required to launch this isolated Harness.");
  }

  async function createSession(input: CreateSessionInput) {
    if (input.harnessSpec?.type !== "template") return null;
    const adapter = adapters.get(input.harnessSpec.name);
    if (!adapter || input.protocol !== adapter.agent?.protocol.id) return null;
    const preferences = config();
    const auth = memoryAuth(preferences, adapter.id);
    if (auth.enabled !== true || typeof auth.providerId !== "string" ||
        disabled(preferences).some(id => id === auth.providerId || id === adapter.id)) return null;
    if (auth.providerId !== providerManifest.id) throw new Error("The selected memory provider is not available in this Host.");
    if (auth.readPersonal !== true && auth.readWorkspace !== true && auth.contribute !== true) return null;
    const environment = input.environment;
    if (!environment || environment.environment.kind !== "local" ||
        !["workspace", "read_only"].includes(environment.profile) ||
        environment.workspace.roots.length !== 1 || environment.workspace.roots[0]?.path !== environment.workspace.cwd) {
      throw new Error("Memory requires an isolated local session with one workspace.");
    }
    const workspace = realpathSync(environment.workspace.cwd);
    const environmentProfile = environment.profile === "read_only" ||
      environment.workspace.roots[0]?.mode === "read_only" ? "read_only" : "workspace";
    const protectedEnvironment = createLocalWorkspaceBinding(workspace, environmentProfile);
    const originalOverrides = record(environment.overrides);
    const baseOverrides = record(protectedEnvironment.overrides);
    if (Object.keys(originalOverrides).some(key => key !== "deny_read" &&
        JSON.stringify(originalOverrides[key]) !== JSON.stringify(baseOverrides[key]))) {
      throw new Error("Custom isolation settings must be applied by a verified protected-session adapter.");
    }
    const denied = originalOverrides.deny_read;
    if (!Array.isArray(denied) || denied.length > 128 || denied.some(value =>
      typeof value !== "string" || value.length > 4096 || value.includes("\0"))) throw new Error("Invalid denied path list.");
    protectedEnvironment.overrides.deny_read.push(...denied);
    const mountMode = environmentProfile === "read_only" ? "read_only" : "read_write";
    protectedEnvironment.workspace.roots[0]!.mode = mountMode;

    const dataRoot = realpathSync(data());
    if (inside(workspace, dataRoot) || inside(dataRoot, workspace) || !lstatSync(workspace).isDirectory()) {
      throw new Error("The workspace must not overlap the Host's private data.");
    }
    const boundWorkspace = auth.readWorkspace === true && typeof auth.workspace === "string" && auth.workspace === workspace;
    const contribute = auth.contribute === true && auth.workspace === workspace && projection.has(adapter.id);
    if (!boundWorkspace && auth.readPersonal !== true && !contribute) return null;
    const revision = settings(preferences, adapter.id).revision;
    const activeGeneration = firstAuthorizedRevision;
    const authorized = () => {
      const now = config();
      return activeGeneration === firstAuthorizedRevision && !disabled(now).some(id =>
        id === providerManifest.id || id === adapter.id) && settings(now, adapter.id).revision === revision;
    };
    const launchKey = input.idempotencyKey;
    if (typeof launchKey !== "string" || !/^new-chat:[0-9a-f-]{36}$/.test(launchKey)) throw new Error("Invalid session request.");
    const existing = launches.get(launchKey);
    if (existing) return existing;
    const task = (async () => {
      const { host, provider } = await ensure();
      if (!authorized()) throw new Error("Memory authorization changed before session creation.");
      const granted = resolveContractBindings({ plugins: [adapter, providerManifest].map(manifest => ({
        manifest, pluginDir: "", source: "bundled" as const,
      })) }).plan;
      const slots = toKernelContractSlots(granted, adapter.id);
      const environment = protectedEnvironment;
      environment.overrides.deny_read.push(dataRoot, root());
      const bindings = [...(auth.readPersonal === true ? [{ id: "personal", scope: userScope() }] : []),
        ...(boundWorkspace ? [{ id: "workspace", scope: workspaceScope(workspace) }] : [])].map(({ id, scope }) => ({
        bindingId: id, scopeId: scope.kind === "workspace" ? scope.workspace : "personal",
        scope, store: store(scope), actions, isAuthorized: authorized,
      }));
      const isolated = isolatedCodingSpec(readFileSync(join(__dirname, "coding-isolated.gz")), { program: nodeExecutable() });
      const grants = buildAgentSessionGrants(adapter, granted).filter(grant =>
        grant.resource_pattern === "/fs" || grant.resource_pattern.startsWith("/models/")).map(grant =>
        grant.resource_pattern === "/fs" && mountMode === "read_only" ? { ...grant, actions: ["read", "stat", "readdir"] } : grant);
      const spawn = (name: string, authorizedGrants: typeof grants, receipt?: unknown) => {
        if (!authorized()) throw new Error("Memory authorization changed before spawn.");
        return host.sessions.createSession({
          harnessSpec: { type: "template", name }, protocol: adapter.agent!.protocol.id,
          traits: [...adapter.agent!.protocol.traits ?? []],
          metadata: receipt ? { duya_memory_session: JSON.parse(JSON.stringify(receipt)) as JsonValue } : {},
          mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: mountMode }],
          environment, grants: authorizedGrants, idempotencyKey: launchKey,
        });
      };
      async function startContributionOnly() {
        const template = `duya-memory-${randomUUID()}`;
        await host.client.harnesses.register(template, isolated);
        try { return { template, actor: await spawn(template, grants) }; }
        catch (error) { await host.client.harnesses.unregister(template).catch(() => {}); throw error; }
      }
      const session = bindings.length ? await createMemoryContractSession({
        registry: provider.bindings, resource: provider.resource, selection: { providerPluginId: providerManifest.id, slots },
        spec: isolated, environment, protectedPaths: [dataRoot, root()],
        grants, bindings,
        register: (name, spec, slots) => host.client.harnesses.register(name, spec, { contractSlots: slots }),
        unregister: name => host.client.harnesses.unregister(name),
        kill: id => host.client.actors.kill(id),
        spawn,
      }) : await startContributionOnly();
      if (contribute) {
        try {
          if (!Number.isSafeInteger(revision) || !authorized()) throw new Error("Invalid contribution authorization revision.");
          evidence().admission({ actor: session.actor.actor_id, template: session.template, workspace,
            profile: environmentProfile, harness: adapter.id, revision: revision as number });
        } catch (error) {
          await host.client.actors.kill(session.actor.actor_id).catch(() => {});
          await host.client.harnesses.unregister(session.template).catch(() => {});
          throw error;
        }
      }
      ownedTemplates.add(session.template);
      return session.actor;
    })();
    launches.set(launchKey, task);
    void task.catch(() => { launches.delete(launchKey); });
    if (launches.size > 256) launches.delete(launches.keys().next().value!);
    return task;
  }

  function operatorScopes(contributorsOnly = false) {
    const prefs = config();
    const scopes = new Map<string, { path?: string; scope: MemoryScope }>([["personal", { scope: userScope() }]]);
    for (const adapter of adapters.values()) {
      const auth = memoryAuth(prefs, adapter.id);
      if (auth.enabled !== true || auth.providerId !== providerManifest.id || (contributorsOnly ? auth.contribute !== true : auth.readWorkspace !== true && auth.contribute !== true) ||
          disabled(prefs).includes(adapter.id) || typeof auth.workspace !== "string" || !isAbsolute(auth.workspace)) continue;
      try {
        const path = realpathSync(auth.workspace);
        const privateRoot = realpathSync(data());
        if (path === auth.workspace && lstatSync(path).isDirectory() && !inside(path, privateRoot) && !inside(privateRoot, path)) {
          scopes.set(workspaceId(path), { path, scope: workspaceScope(path) });
        }
      } catch { /* Removed or invalid workspace is not offered. */ }
    }
    return scopes;
  }

  return {
    start() {
      if (process.platform !== "linux" || autoTimer) return;
      if (autoStop.signal.aborted) autoStop = new AbortController();
      autoTimer = setInterval(runBackground, 15000);
      autoTimer.unref();
      runBackground();
    },
    keepRunning() {
      try { return active() && reflection().automatic === true; } catch { return false; }
    },
    createSession,
    async operation(id: unknown, operation: unknown, payload: unknown) {
      if (typeof id === "string" && operation === "status" && projection.has(id)) {
        return { sessionEvidence: process.platform === "linux" };
      }
      if (id !== providerManifest.id) throw new Error("Unknown trusted plug-in service.");
      if (operation === "status") {
        const enabled = active();
        const jobs = enabled && reflection().automatic === true ? [...operatorScopes().values()].filter(scope => scope.path).map(({ path, scope }) => {
          const current = store(scope);
          const status = current.autoDream.status(Date.now(), policy(current.projectId));
          return { path, running: !!status.running, decision: status.last_decision, lastSuccess: status.last_success_ms };
        }) : [];
        return { enabled, registered: !!running && enabled, automaticSupported: process.platform === "linux", jobs, error: latestError };
      }
      if (operation === "preview-destinations") {
        const opts = record(payload);
        if (!active() || typeof opts.profile !== "string") throw new Error("Choose a model profile.");
        const { host: next } = await ensure();
        const route = await resolveDreamModel(next.client, data(), opts.profile);
        if (!route?.available) throw new Error("This model route is not available for background reflection.");
        const scopes = [...operatorScopes(true).values()].filter(scope => scope.path);
        if (!scopes.length) throw new Error("Authorize a contributing workspace first.");
        return { service: route.destination.provider, model: route.destination.model,
          endpoint: route.destination.endpoint, local: Boolean(route.destination.localService), paths: scopes.map(scope => scope.path),
          approvals: Object.fromEntries(scopes.map(({ scope }) => {
            const id = scopedStoreId(scope);
            return [id, destinationApproval(id, route.destination)];
          })) };
      }
      if (!active()) throw new Error("Enable the memory plugin before managing memories.");
      if (operation === "scopes") return [...operatorScopes()].map(([id, value]) => ({ id, path: value.path }));
      if (!["list", "published-files", "published-file", "set-rule", "revoke-entry", "review", "approve", "reject", "history", "sources", "exclude-source", "preview-source"].includes(String(operation))) throw new Error("Unknown memory operation.");
      const args = record(payload);
      const scope = operatorScopes().get(typeof args.scopeId === "string" ? args.scopeId : "personal");
      if (!scope) throw new Error("The workspace is no longer authorized.");
      const current = store(scope.scope);
      if (operation === "history") return scope.path ? current.autoDream.history() : [];
      if (operation === "sources") return scope.path ? evidence().sources(scope.path) : [];
      if (operation === "exclude-source" && scope.path && typeof args.actor === "string") return evidence().exclude(args.actor, scope.path);
      if (operation === "review" || operation === "approve" || operation === "reject" || operation === "preview-source") {
        if (!scope.path) return null;
        const status = current.autoDream.status(Date.now(), policy(current.projectId));
        if (typeof status.pending_candidate_id !== "string") return operation === "review" ? { status } : null;
        if (operation === "reject" && args.candidate_id === status.pending_candidate_id) return current.autoDream.reject(status.pending_candidate_id);
        const candidate = current.review(status.pending_candidate_id);
        const allowed = candidate.changes.every(change => change.entry.input_refs.every(ref =>
          evidence().canReview(ref.session_id, scope.path!)));
        if (!allowed) {
          if (operation === "review") return { status, unavailable: true };
          throw new Error("The candidate's source permission changed.");
        }
        if (operation === "review") return { status, candidate };
        if (operation === "preview-source" && args.candidateId === candidate.candidate_id &&
            typeof args.sessionId === "string" && typeof args.entryId === "string" &&
            candidate.changes.some(change => change.entry.evidence_refs.some(ref =>
              ref.session_id === args.sessionId && ref.entry_id === args.entryId))) {
          const { host: next } = await ensure();
          const reader = evidence();
          const rows = new Set<Admission>();
          const { evidence: excerpt } = await reader.export(next.client.actors, scope.path, current.projectId,
            new Map(), 0, Date.now(), rows, args.sessionId);
          if (!active() || ![...rows].every(row => reader.current(row))) throw new Error("The source permission changed.");
          const stillPending = current.autoDream.status(Date.now(), policy(current.projectId)).pending_candidate_id;
          if (stillPending !== candidate.candidate_id) throw new Error("The reviewed candidate changed.");
          const entries = excerpt.sessions.flatMap(session => session.segments.flatMap(segment =>
            segment.turns.flatMap(turn => turn.entries)));
          return entries.find(entry => entry.entry_id === args.entryId)?.text ?? null;
        }
        if (operation === "approve" && typeof args.candidate_id === "string" && args.candidate_id === candidate.candidate_id &&
          typeof args.candidate_digest === "string" && typeof args.base_version === "number" && typeof args.revocation_epoch === "number") {
          return current.publish({ candidate_id: args.candidate_id, candidate_digest: args.candidate_digest,
            base_version: args.base_version, revocation_epoch: args.revocation_epoch });
        }
        throw new Error("Review the current candidate before changing it.");
      }
      if (operation === "published-files" || operation === "published-file") {
        // The authorized scope above is the sole input to the canonical Markdown renderer.
        // Do not interpret a renderer-supplied name as a local file path.
        const { manifest, files } = current.previewPublished();
        const version = manifest.version_id, epoch = manifest.revocation_epoch;
        if (operation === "published-files") {
          const offset = args.offset ?? 0;
          if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
              (offset > 0 && (args.version !== version || args.epoch !== epoch))) {
            throw new Error("The memory view changed. Refresh its file list.");
          }
          const names = [...files.keys()].sort((a, b) => {
            const rank = (path: string) => path === "summary.md" ? 0 : path === "MEMORY.md" ? 1 : path === "rules.md" ? 2 : 3;
            return rank(a) - rank(b) || a.localeCompare(b);
          });
          return { version, epoch, entries: manifest.entry_count, paths: names.slice(offset, offset + 100),
            nextOffset: offset + 100 < names.length ? offset + 100 : null };
        }
        if (args.version !== version || args.epoch !== epoch || typeof args.path !== "string") {
          throw new Error("The memory view changed. Refresh its file list.");
        }
        const content = files.get(args.path);
        if (content === undefined) throw new Error("This file does not exist in the approved memory view.");
        if (Buffer.byteLength(content) > 256 * 1024) throw new Error("This file is too large to preview.");
        return { path: args.path, content };
      }
      if (operation === "list") return current.show().entries.slice(0, 250);
      if (operation === "set-rule" && typeof args.key === "string" && typeof args.value === "string") {
        return current.setRule(args.key, args.value);
      }
      if (operation === "revoke-entry" && typeof args.entryId === "string") return current.revokeEntry(args.entryId);
      throw new Error("Invalid memory operation payload.");
    },
    async stop() {
      autoStop.abort();
      if (autoTimer) { clearInterval(autoTimer); autoTimer = undefined; }
      await autoJob;
      generation++;
      if (timer) { clearInterval(timer); timer = undefined; }
      await pendingHost?.catch(() => {});
      await infrastructure?.close();
      for (const name of ownedTemplates) await host?.client.harnesses.unregister(name).catch(() => {});
      ownedTemplates.clear(); launches.clear(); releaseStores();
      await host?.dispose();
      host = undefined; pendingHost = undefined; running = undefined; infrastructure = undefined;
    },
  };
}

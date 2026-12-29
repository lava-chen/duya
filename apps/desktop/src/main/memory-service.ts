import { canRestoreOnSend } from "./session-recovery-queue";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { shell } from "electron";
import { isAbsolute, join, relative, sep } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import manifest from "@duya/agent-dreaming/duya-plugin.json";
import codingManifest from "@duya/agent-coding/duya-plugin.json";
import { isolatedCodingSpec } from "@duya/agent-coding/isolation";
import { createMemoryContractSession, memoryContractPlan, readMemorySessionReceipt, restoreMemoryContractSession } from "@duya/agent-dreaming/host-session";
import { startMemoryHostService } from "@duya/agent-dreaming/host-service";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import { InfrastructureServices } from "@duya/plugin/node";
import { buildAgentSessionGrants, parsePluginManifest, resolveContractBindings, toKernelContractSlots } from "@duya/plugin";
import type { CreateSessionInput } from "@duya/plugin/session";
import { ensureLocalHost, isWorkspaceCodegraph, loadMcpServers, loadRegisteredProfiles, protectedMcpBlocker, resolveDreamModel, mountApprovedDreamModel, type LocalHostHandle } from "@duya/client/host";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { JsonValue, ActorRecord, JournalEvent } from "@duya-ai/protocol";
import type { createKernelHost } from "./kernel-host";
import { desktopWorkspaceCodegraph } from "./workspace-codegraph";

import { codingEvidenceProjection } from "@duya/agent-coding/session-evidence";
import { memoryEvidence, type Admission } from "./memory-evidence";
import { checkAutoDream } from "@duya/agent-dreaming/auto-scheduler";
import { destinationApproval, parseAutoDreamPolicy } from "@duya/agent-dreaming/auto-policy";
import { eligibleForAutomaticPublish } from "@duya/agent-dreaming/auto-publish-policy";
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

export function desktopPluginServices(kernel: ReturnType<typeof createKernelHost>, connectors?: { toolResources(): Promise<string[]> }) {
  const providerManifest = parsePluginManifest(manifest);
  const consumer = parsePluginManifest(codingManifest);
  // The composition root supplies only trusted isolated executables it knows how to start.
  const adapters = new Map([[consumer.agent!.harnessName!, consumer]]);
  let host: LocalHostHandle | undefined;
  let pendingHost: Promise<LocalHostHandle> | undefined;
  let resettingHost: Promise<void> | undefined;
  let infrastructure: InfrastructureServices | undefined;
  let running: Awaited<ReturnType<typeof startMemoryHostService>> | undefined;
  const openStores = new Map<string, MemoryStore>();
  const ownedTemplates = new Set<string>();
  // Only the Host that created or verified a protected session may attach new accounts.
  const connectorSessions = new Map<string, string>();
  const recoveredProviders = new Map<string, Awaited<ReturnType<typeof startMemoryHostService>>>();
  const recoveredTemplates = new Set<string>();
  let restoringSession = false;
  async function closeRecoveredProviders() {
    const templates = [...recoveredTemplates];
    const closing = [...recoveredProviders.values()];
    recoveredTemplates.clear();
    recoveredProviders.clear();
    await Promise.allSettled(templates.map(async name => {
      await host?.client.harnesses.unregister(name);
      ownedTemplates.delete(name);
    }));
    await Promise.allSettled(closing.map(service => service.close()));
  }
  const launches = new Map<string, Promise<{ actor_id: string; status: import("@duya-ai/protocol").ActorStatus; cp_seq: number }>>();
  let latestError: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let generation = 0;
  let firstAuthorizedRevision = 0;
  const data = () => kernel.localPluginDataDir();
  const workspaceTools = desktopWorkspaceCodegraph(data, () => kernel.localSocketPath());
  const root = () => join(data(), "dm");
  // The parent mask already covers nested storage. Mounting another mask
  // inside it can make bubblewrap fail before the shell even starts.
  const protectedMemoryPaths = (dataRoot: string, storage: string) => {
    const canonicalStorage = realpathSync(storage);
    return inside(dataRoot, canonicalStorage) ? [dataRoot] : [dataRoot, canonicalStorage];
  };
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
  // Park contributing actors before the evidence quiet period. Active actors block local inference.
  const codingSpec = (contributing: boolean) => isolatedCodingSpec(readFileSync(join(__dirname, "coding-isolated.gz")), {
    program: nodeExecutable(), args: contributing ? ["--idle-ms", "15000"] : [],
  });
  const allProjects = "coding-new-isolated-projects/v1";
  function projectAutomation(prefs = config()) {
    const auth = memoryAuth(prefs, consumer.id), grant = record(auth.projectAutomation);
    if (auth.enabled !== true || auth.providerId !== providerManifest.id || auth.readProjects !== true ||
        disabled(prefs).includes(consumer.id) || typeof grant.id !== "string" || !/^[a-f0-9-]{36}$/.test(grant.id) ||
        typeof grant.profile !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(grant.profile) ||
        typeof grant.approval !== "string" || !/^[a-f0-9]{64}$/.test(grant.approval)) return;
    return { id: grant.id, profile: grant.profile, approval: grant.approval };
  }
  function automatic() {
    const prefs = config(), auth = memoryAuth(prefs, consumer.id);
    return !!projectAutomation(prefs) || (auth.enabled === true && auth.contribute === true &&
      auth.providerId === providerManifest.id && reflection(prefs).automatic === true);
  }
  function evidence() {
    createPrivateDirectory(root());
    createPrivateDirectory(admissionDirectory());
    return memoryEvidence(admissionDirectory(), row => {
      const prefs = config(), selection = memoryAuth(prefs, row.harness);
      let canonical: string;
      try { canonical = realpathSync(row.workspace); } catch { return false; }
      if (row.projectGrant !== undefined) {
        return row.harness === consumer.id && canonical === row.workspace && !disabled(prefs).includes(providerManifest.id) &&
          projectAutomation(prefs)?.id === row.projectGrant;
      }
      return !disabled(prefs).some(id => id === providerManifest.id || id === row.harness) &&
        settings(prefs, row.harness).revision === row.revision && selection.enabled === true &&
        selection.providerId === providerManifest.id && selection.contribute === true && selection.workspace === row.workspace &&
        canonical === row.workspace;
    }, projection);
  }
  const reflection = (prefs = config()) => record(record(settings(prefs, providerManifest.id).value).reflection);
  function policy(scopeId: string, prefs = config()) {
    const opts = reflection(prefs), source = memoryAuth(prefs, consumer.id);
    const projects = projectAutomation(prefs);
    if (projects) return parseAutoDreamPolicy({
      enabled: true, model_profile: projects.profile, min_idle_hours: 45 / 3600, min_new_sessions: 1,
      min_interval_hours: opts.intervalHours ?? 1, egress_policy: "approved_destination",
    });
    const setupComplete = typeof source.homeSourceReceipt !== "string" || source.homeSourceReceipt === opts.homeSourceReceipt;
    return parseAutoDreamPolicy({
      enabled: opts.automatic === true && setupComplete, model_profile: opts.modelProfile || undefined,
      min_idle_hours: 45 / 3600, min_new_sessions: 1, min_interval_hours: opts.intervalHours ?? 24,
      egress_policy: "approved_destination", destination_approval: record(opts.destinations)[scopeId],
    });
  }
  type SettingsSnapshot = { revision: number; value: Record<string, unknown> };
  const readSettings = (client: Awaited<ReturnType<typeof connectWsClient>>, id: string) =>
    client.call<SettingsSnapshot>("config.plugins.settings.get", { id });
  const saveSettings = (client: Awaited<ReturnType<typeof connectWsClient>>, id: string, revision: number, value: Record<string, unknown>) =>
    client.call<SettingsSnapshot>("config.plugins.settings.save", { id, revision, value });
  function workspacePath(value: unknown) {
    if (typeof value !== "string" || value.length > 4096 || !isAbsolute(value) || value.includes("\0")) {
      throw new Error("Choose a local workspace folder.");
    }
    const path = realpathSync(value), privateRoot = realpathSync(data());
    if (!lstatSync(path).isDirectory() || inside(path, privateRoot) || inside(privateRoot, path)) {
      throw new Error("Choose a workspace that does not overlap private Duya data.");
    }
    return path;
  }
  function setupStatus() {
    const prefs = config(), opts = reflection(prefs), auth = memoryAuth(prefs, consumer.id);
    if (process.platform !== "linux" || disabled(prefs).includes(providerManifest.id) || disabled(prefs).includes(consumer.id)) {
      return { state: "error", reason: "unavailable" };
    }
    const automation = projectAutomation(prefs);
    if (automation || (auth.enabled === true && auth.readProjects === true &&
        auth.providerId === providerManifest.id && auth.contribute !== true)) {
      const profile = loadRegisteredProfiles(data()).find(item => item?.id === automation?.profile);
      const now = Date.now();
      const contributing = automation ? evidence().workspaces() : new Set<string>();
      const projects = [...operatorScopes()].flatMap(([id, { path, scope }]) => {
        if (!path) return [];
        const current = store(scope);
        const job = current.autoDream.status(now, policy(current.projectId, prefs));
        const state = job.pending_candidate_id ? "review" : !contributing.has(path) || !job.enabled ? "paused"
          : job.running ? "running" : ["model_unavailable", "egress_not_approved"].includes(job.last_decision ?? "") ? "model"
          : job.last_decision === "foreground_busy" ? "busy" : job.retry_at_ms ? "failed"
          : job.last_success_ms ? "done" : "waiting";
        return [{ id, path, state, entries: current.show().entries.length, lastSuccess: job.last_success_ms,
          nextCheck: contributing.has(path) && job.enabled && !job.running && !job.pending_candidate_id &&
            job.next_check_ms > now ? job.next_check_ms : null }];
      });
      return { state: "projects", enabled: !!automation, projects, failed: !!latestError,
        modelLabel: profile && ("accountId" in profile ? profile.modelId : profile.upstreamModel) };
    }
    if (auth.enabled !== true || auth.providerId !== providerManifest.id || auth.contribute !== true || typeof auth.workspace !== "string") {
      return { state: "unconfigured" };
    }
    const workspace = auth.workspace, scopeId = workspaceId(workspace);
    try { if (workspace !== workspacePath(workspace)) return { state: "error", reason: "workspace_unavailable", workspace, scopeId }; }
    catch { return { state: "error", reason: "workspace_unavailable", workspace, scopeId }; }
    const current = store(workspaceScope(workspace));
    const status = current.autoDream.status(Date.now(), policy(current.projectId, prefs));
    const hasSources = evidence().sources(workspace).length > 0;
    const reason = status.last_decision ?? (!hasSources ? "no_sources" : null);
    const problems = ["model_unavailable", "egress_not_approved", "failed", "backoff"];
    const state = !opts.automatic || !status.enabled ? "paused" : status.running ? "running"
      : status.pending_candidate_id ? "review" : !opts.modelProfile || problems.includes(reason ?? "") || status.retry_at_ms && status.retry_at_ms > Date.now() || latestError ? "error"
      : !hasSources || ["no_increment", "insufficient_sessions", "foreground_busy"].includes(reason ?? "") ? "waiting"
      : status.next_check_ms > Date.now() ? "scheduled" : "waiting";
    return { state, workspace, scopeId, lastSuccess: status.last_success_ms ?? undefined,
      nextCheck: (state === "scheduled" || state === "error") && status.next_check_ms > Date.now() ? status.next_check_ms : undefined,
      reason: state === "error" ? (!opts.modelProfile ? "model_unavailable" : status.last_outcome?.failure ?? reason ?? "failed") : reason ?? undefined,
      modelLabel: typeof opts.modelProfile === "string" ? (loadRegisteredProfiles(data()).flatMap(profile =>
        profile?.id === opts.modelProfile ? ["accountId" in profile ? profile.modelId : profile.upstreamModel] : [])[0]) : undefined,
      autoPublish: record(opts.autoPublish)[current.projectId] === true };
  }
  async function previewOnboarding(next: LocalHostHandle, raw: unknown) {
    const workspace = workspacePath(raw);
    const prefs = config();
    if (disabled(prefs).includes(consumer.id)) throw new Error("Enable Coding before selecting its conversation source.");
    const current = memoryAuth(prefs, consumer.id), opts = reflection(prefs);
    if (current.enabled === true && typeof current.providerId === "string" && current.providerId !== providerManifest.id) {
      throw new Error("Coding is using another memory provider; change it before enabling Dreaming.");
    }
    const replacesWorkspace = (current.contribute === true || current.readWorkspace === true) &&
      typeof current.workspace === "string" && current.workspace !== workspace ? current.workspace : undefined;
    const ids = [...new Set([
      ...(typeof opts.modelProfile === "string" ? [opts.modelProfile] : []),
      ...loadRegisteredProfiles(data()).filter(profile => profile && typeof profile.id === "string" && profile.id !== "default")
        .map(profile => profile.id).sort(),
    ])];
    for (const id of ids) {
      const route = await resolveDreamModel(next.client, data(), id);
      if (!route?.available || !route.current()) continue;
      const { provider, model, endpoint, localService } = route.destination;
      const scope = scopedStoreId(workspaceScope(workspace));
      const approval = destinationApproval(scope, route.destination);
      const consent = createHash("sha256").update(JSON.stringify([approval, replacesWorkspace ?? null,
        settings(prefs, consumer.id).revision ?? 0, settings(prefs, providerManifest.id).revision ?? 0])).digest("hex");
      return { workspace, replacesWorkspace, modelLabel: provider + " · " + model, endpoint, local: Boolean(localService),
        approval: consent, destination: approval, scope, id, route, prefs, autoPublish: record(opts.autoPublish)[scope] === true && current.workspace === workspace && current.contribute === true };
    }
    throw new Error("No available model for Dreaming. Connect or choose a model first.");
  }
  let onboardingBusy = false;
  async function updateOnboarding(operation: string, payload: unknown) {
    if (onboardingBusy) throw new Error("Another Dreaming settings change is in progress.");
    onboardingBusy = true;
    let settingsClient: Awaited<ReturnType<typeof connectWsClient>> | undefined;
    try {
      const args = record(payload);
      const { host: next } = await ensure();
      const endpoint = await kernel.getEndpoint();
      if (!endpoint.localConnectorHost) throw new Error("Connect to the verified local Kernel first.");
      const writer = settingsClient = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
      if (projectAutomation()) throw new Error("Manage automatic project memory in Coding settings.");
      if (operation === "onboarding-start") {
        const setup = await previewOnboarding(next, args.workspace);
        if (args.approval !== setup.approval || typeof args.autoPublish !== "boolean") {
          throw new Error("Workspace, settings or model changed. Confirm the destination again.");
        }
        const codingRevision = Number(settings(setup.prefs, consumer.id).revision ?? 0);
        const dreamRevision = Number(settings(setup.prefs, providerManifest.id).revision ?? 0);
        const oldCoding = record(settings(setup.prefs, consumer.id).value);
        const oldDream = record(settings(setup.prefs, providerManifest.id).value);
        const previous = memoryAuth(setup.prefs, consumer.id);
        const sameSource = previous.enabled === true && previous.providerId === providerManifest.id &&
          previous.contribute === true && previous.workspace === setup.workspace;
        let addedRevision: number | undefined;
        const needsGrant = !sameSource || previous.readWorkspace !== true;
        const sourceReceipt = needsGrant ? randomUUID() : previous.homeSourceReceipt;
        try {
          if (needsGrant) {
            const granted = await saveSettings(writer, consumer.id, codingRevision, {
              ...oldCoding, memory: { ...previous, enabled: true, providerId: providerManifest.id, workspace: setup.workspace,
                contribute: true, readWorkspace: true, homeSourceReceipt: sourceReceipt,
                homeReadWorkspace: previous.workspace === setup.workspace && previous.readWorkspace === true
                  ? previous.homeReadWorkspace === true : true },
            });
            addedRevision = granted.revision;
          }
          if (!active() || !setup.route.current()) throw new Error("Dreaming or the model changed. Confirm again.");
          if (Number(settings(config(), consumer.id).revision ?? 0) !== (addedRevision ?? codingRevision)) {
            throw new Error("Workspace permissions changed. Confirm again.");
          }
          const opts = record(oldDream.reflection);
          const destinations = { ...record(opts.destinations) }, autoPublish = { ...record(opts.autoPublish) };
          if (setup.replacesWorkspace) {
            const replaced = scopedStoreId(workspaceScope(setup.replacesWorkspace));
            delete destinations[replaced];
            delete autoPublish[replaced];
          }
          await saveSettings(writer, providerManifest.id, dreamRevision, {
            ...oldDream, reflection: { ...opts, automatic: true, modelProfile: setup.id, homeSourceReceipt: sourceReceipt,
              destinations: { ...destinations, [setup.scope]: setup.destination },
              autoPublish: { ...autoPublish, [setup.scope]: args.autoPublish } },
          });
        } catch (error) {
          if (addedRevision !== undefined) await saveSettings(writer, consumer.id, addedRevision, oldCoding).catch(() => {});
          throw error;
        }
        runBackground();
      } else {
        const prefs = config();
        const auth = memoryAuth(prefs, consumer.id);
        if (typeof args.workspace !== "string" || auth.workspace !== args.workspace ||
            auth.providerId !== providerManifest.id || auth.contribute !== true) throw new Error("The selected source changed. Reload Dreaming.");
        const dreaming = await readSettings(writer, providerManifest.id);
        if (operation === "onboarding-revoke") {
          const coding = await readSettings(writer, consumer.id);
          const current = record(coding.value.memory);
          if (current.workspace !== args.workspace || current.providerId !== providerManifest.id || current.contribute !== true) {
            throw new Error("The selected source changed. Reload Dreaming.");
          }
          const opts = record(dreaming.value.reflection);
          // Disable first; if the second CAS conflicts, processing remains paused.
          // A later re-grant cannot reuse the old destination or auto-publish opt-in.
          const scope = scopedStoreId(workspaceScope(args.workspace));
          const destinations = { ...record(opts.destinations) }, autoPublish = { ...record(opts.autoPublish) };
          delete destinations[scope];
          delete autoPublish[scope];
          await saveSettings(writer, providerManifest.id, dreaming.revision, {
            ...dreaming.value, reflection: { ...opts, automatic: false, destinations, autoPublish },
          });
          await saveSettings(writer, consumer.id, coding.revision, {
            ...coding.value, memory: { ...current, contribute: false, homeReadWorkspace: false, homeSourceReceipt: null,
              readWorkspace: current.homeReadWorkspace === true ? false : current.readWorkspace === true },
          });
        } else {
          await saveSettings(writer, providerManifest.id, dreaming.revision, {
            ...dreaming.value, reflection: { ...record(dreaming.value.reflection), automatic: false },
          });
        }
      }
      return setupStatus();
    } finally { settingsClient?.close(); onboardingBusy = false; }
  }
  let autoJob: Promise<void> | undefined;
  let autoStop = new AbortController();
  let autoTimer: NodeJS.Timeout | undefined;
  async function runScope(next: LocalHostHandle, path: string, scope: MemoryScope, explicit = false) {
    const source = evidence();
    const current = store(scope);
    const prefs = config();
    const selected = policy(current.projectId, prefs);
    const projects = projectAutomation(prefs);
    const used = new Set<Admission>();
    const hostPolicy = () => active() && !autoStop.signal.aborted &&
      settings(config(), providerManifest.id).revision === settings(prefs, providerManifest.id).revision &&
      settings(config(), consumer.id).revision === settings(prefs, consumer.id).revision &&
      [...used].every(row => source.current(row));
    if (!explicit && (!selected.enabled || Date.now() < current.autoDream.status(Date.now(), selected).next_check_ms)) return;
    if (!source.sources(path).length) return;
    const health = await next.client.health();
    let route: Awaited<ReturnType<typeof resolveDreamModel>>;
    // Bind the opt-in to the exact destination before deriving a scope-specific approval.
    if (projects) {
      route = await resolveDreamModel(next.client, data(), projects.profile);
      if (route && destinationApproval(allProjects, route.destination) === projects.approval) {
        selected.approval = destinationApproval(current.projectId, route.destination);
      } else route = undefined;
    }
    const result = await checkAutoDream(current, selected, {
      client: next.client, socket: kernel.localSocketPath(), policyCurrent: hostPolicy,
      async model(id) {
        if (!health.capabilities?.includes("connection-scoped-providers-v1")) return;
        if (!projects) route = await resolveDreamModel(next.client, data(), id);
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
    if (result.decision === "completed" && result.candidate_id &&
        (projects || record(reflection(prefs).autoPublish)[current.projectId] === true) && hostPolicy() && route?.current()) {
      const candidate = current.review(result.candidate_id);
      if (eligibleForAutomaticPublish(candidate.changes) && candidate.changes.every(change =>
        change.entry.input_refs.length > 0 && change.entry.input_refs.every(ref => source.canReview(ref.session_id, path)))) {
        current.publish(candidate);
      }
    }
    return result;
  }
  function runBackground() {
    if (autoJob) return;
    autoJob = (async () => {
      if (!active() || !automatic() || autoStop.signal.aborted) return;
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
    await resettingHost;
    if (!active()) throw new Error("The selected memory provider is disabled.");
    if (process.platform !== "linux") throw new Error("Desktop memory requires a supported isolated Harness runtime.");
    if (!pendingHost) {
      const attempt = generation;
      pendingHost = (async () => {
        const endpoint = await kernel.getEndpoint();
        if (!endpoint.localConnectorHost) throw new Error("Memory requires a verified local Kernel.");
        const next = await ensureLocalHost({ dataDir: data(), socketPath: kernel.localSocketPath(),
          profiles: [], ephemeral: true, allowStdioMcp: false, deferWorkspaceCodegraph: true });
        if (generation !== attempt) { await next.dispose(); throw new Error("Memory host restarted."); }
        host = next;
        next.client.onClose(() => {
          if (host !== next || generation !== attempt) return;
          generation++;
          firstAuthorizedRevision++;
          if (timer) { clearInterval(timer); timer = undefined; }
          const previous = infrastructure;
          resettingHost = (async () => {
            await closeRecoveredProviders();
            await previous?.close().catch(() => {});
            await next.dispose().catch(() => {});
            ownedTemplates.clear(); connectorSessions.clear(); launches.clear();
            if (host === next) {
              host = undefined; pendingHost = undefined; running = undefined; infrastructure = undefined;
            }
          })().finally(() => { resettingHost = undefined; });
        });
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
            if (!active()) { firstAuthorizedRevision++; const job = autoJob; void Promise.resolve(job).then(async () => {
              await closeRecoveredProviders();
              await infrastructure?.reconcile([]);
            }).catch(() => {
              latestError = "Could not stop the memory provider.";
            }); }
          } catch { firstAuthorizedRevision++; void Promise.resolve(autoJob).then(async () => {
            await closeRecoveredProviders();
            await infrastructure?.reconcile([]);
          }).catch(() => {}); }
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

  function selectedMemory(id: string) {
    const preferences = config();
    const auth = memoryAuth(preferences, id);
    if (auth.enabled !== true || typeof auth.providerId !== "string" ||
        disabled(preferences).some(plugin => plugin === auth.providerId || plugin === id)) return null;
    if (auth.providerId !== providerManifest.id) throw new Error("The selected memory provider is not available in this Host.");
    return auth.readProjects === true || auth.readPersonal === true || auth.readWorkspace === true || auth.contribute === true ? { auth, preferences } : null;
  }

  async function createSession(input: CreateSessionInput) {
    if (input.harnessSpec?.type !== "template") return null;
    const adapter = adapters.get(input.harnessSpec.name);
    if (!adapter || input.protocol !== adapter.agent?.protocol.id) return null;
    const selection = selectedMemory(adapter.id);
    if (!selection) return null;
    const { auth, preferences } = selection;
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
    const projects = projectAutomation(preferences);
    const boundWorkspace = auth.readProjects === true || auth.readWorkspace === true && typeof auth.workspace === "string" && auth.workspace === workspace;
    const contribute = (!!projects || auth.contribute === true && auth.workspace === workspace) && projection.has(adapter.id);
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
      const protectedPaths = protectedMemoryPaths(dataRoot, root());
      environment.overrides.deny_read = [...new Set([...environment.overrides.deny_read, ...protectedPaths])];
      const bindings = [...(auth.readPersonal === true ? [{ id: "personal", scope: userScope() }] : []),
        ...(boundWorkspace ? [{ id: "workspace", scope: workspaceScope(workspace) }] : [])].map(({ id, scope }) => ({
        bindingId: id, scopeId: scope.kind === "workspace" ? scope.workspace : "personal",
        scope, store: store(scope), actions, isAuthorized: authorized,
      }));
      const isolated = codingSpec(contribute);
      // Keep the Harness's declared /process policy, even on the protected path.
      // Its command execution is still bounded by the protected workspace and Coding approval.
      const grants = buildAgentSessionGrants(adapter, granted).filter(grant =>
        grant.resource_pattern === "/fs" ||
        grant.resource_pattern === "/process" ||
        grant.resource_pattern.startsWith("/models/")).map(grant =>
        grant.resource_pattern === "/fs" && mountMode === "read_only"
          ? { ...grant, actions: ["read", "stat", "readdir"] }
          : grant);
      // Protected sessions only receive bound capabilities from the local owners.
      const mcpGrant = buildAgentSessionGrants(adapter, granted).find(grant => grant.resource_pattern === "/ext/mcp/*");
      if (mcpGrant && denied.every(rule => rule === "**/.env" || rule === "**/.env.*")) {
        const resource = await workspaceTools.prepare(workspace).catch(() => undefined);
        if (resource) grants.push({ ...mcpGrant, resource_pattern: resource, actions: ["call"], policy: "allow" });
      }
      if (mcpGrant && connectors) {
        for (const resource of await connectors.toolResources().catch(() => [])) {
          grants.push({ ...mcpGrant, resource_pattern: resource, actions: ["call"] });
        }
      }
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
        spec: isolated, environment, protectedPaths,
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
            profile: environmentProfile, harness: adapter.id, revision: revision as number, ...(projects && { projectGrant: projects.id }) });
        } catch (error) {
          await host.client.actors.kill(session.actor.actor_id).catch(() => {});
          await host.client.harnesses.unregister(session.template).catch(() => {});
          throw error;
        }
      }
      ownedTemplates.add(session.template);
      if (mcpGrant) connectorSessions.set(session.actor.actor_id, session.template);
      return session.actor;
    })();
    launches.set(launchKey, task);
    void task.catch(() => { launches.delete(launchKey); });
    if (launches.size > 256) launches.delete(launches.keys().next().value!);
    return task;
  }

  async function protectedActor(value: unknown) {
    const id = record(value).actorId;
    if (typeof id !== "string" || !/^act_[a-z0-9]{12,50}$/iu.test(id)) return;
    const endpoint = await kernel.getEndpoint();
    if (!endpoint.localConnectorHost) return;
    const probe = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
    try {
      const { actor } = await probe.actors.get(id);
      const template = actor.harness_spec.type === "template" ? actor.harness_spec.name : "";
      if (record(actor.metadata).protocol !== consumer.agent?.protocol.id || actor.parent_actor_id || actor.fork_source ||
          !/^duya-memory-[0-9a-f-]{36}$/u.test(template) || actor.environment?.environment.kind !== "local" ||
          !["PARKED", "CREATED"].includes(actor.status) || actor.kill_requested || actor.pause_requested ||
          ownedTemplates.has(template)) return;
      return { actor, template };
    } finally { probe.close(); }
  }

  async function recoverProtectedSession(value: unknown, messageKey?: string) {
    if (restoringSession) throw new Error("Another protected session is recovering. Try again shortly.");
    restoringSession = true;
    try {
      const target = await protectedActor(value);
      if (!target) throw new Error("This session cannot be recovered here.");
      const { actor, template } = target;
      if (messageKey) await assertSafeBacklog(actor, messageKey);
      const receipt = readMemorySessionReceipt(actor.metadata);
      if (!receipt || !/^\/ext\/dreaming-[0-9a-f]{32}\/memory$/u.test(receipt.resource)) {
        throw new Error("This session has no recoverable memory authorization. Start a new session instead.");
      }
      const selected = selectedMemory(consumer.id);
      if (!selected) throw new Error("Memory authorization is no longer enabled for Coding.");
      const { auth, preferences } = selected;
      const env = actor.environment!;
      if (!env.workspace.cwd) throw new Error("The original session has no workspace.");
      const workspace = realpathSync(env.workspace.cwd);
      const dataRoot = realpathSync(data());
      const storage = root();
      if (!["workspace", "read_only"].includes(env.profile) || workspace !== env.workspace.cwd ||
          env.workspace.roots.length !== 1 || env.workspace.roots[0]?.path !== workspace ||
          inside(workspace, dataRoot) || inside(dataRoot, workspace) || !lstatSync(workspace).isDirectory() ||
          !actor.mounts.some(mount => mount.virtual_path === "/workspace" && mount.host_path === workspace)) {
        throw new Error("The original protected workspace is no longer valid.");
      }
      const revision = settings(preferences, consumer.id).revision;
      const authGeneration = firstAuthorizedRevision;
      const authorized = () => {
        try {
          const now = config();
          return authGeneration === firstAuthorizedRevision &&
            !disabled(now).some(id => id === providerManifest.id || id === consumer.id) &&
            settings(now, consumer.id).revision === revision;
        } catch { return false; }
      };
      if (!authorized()) throw new Error("Memory authorization changed.");
      const proposed = [
        ...(auth.readPersonal === true ? [{ id: "personal", scope: userScope() }] : []),
        ...(auth.readProjects === true || auth.readWorkspace === true && auth.workspace === workspace ? [{ id: "workspace", scope: workspaceScope(workspace) }] : []),
      ];
      const bindings = proposed.filter(({ id, scope }) => receipt.bindings.some(row =>
        row.bindingId === id && row.scopeKey === scopedStoreId(scope))).map(({ id, scope }) => ({
          bindingId: id, scopeId: scope.kind === "workspace" ? scope.workspace : "personal",
          scope, store: store(scope), actions, isAuthorized: authorized,
        }));
      if (bindings.length !== receipt.bindings.length) throw new Error("The original memory scopes are no longer authorized.");
      const resolved = resolveContractBindings({ plugins: [consumer, providerManifest].map(manifest => ({
        manifest, pluginDir: "", source: "bundled" as const,
      })) }).plan;
      const selection = { providerPluginId: providerManifest.id, slots: toKernelContractSlots(resolved, consumer.id) };
      const current = memoryContractPlan(receipt.resource, bindings, {}, selection);
      const spec = codingSpec(evidence().canReview(actor.actor_id, workspace));
      const { host: next } = await ensure();
      if (!authorized()) throw new Error("Memory authorization changed during recovery.");
      let provider = recoveredProviders.get(receipt.resource);
      let started = false;
      try {
        if (!provider) {
          provider = await startMemoryHostService({
            prefix: receipt.resource.slice(0, -"memory".length), socketRoot: storage,
            registerProvider: input => next.client.resources.registerProvider(input),
            unregisterProvider: name => next.client.resources.unregisterProvider(name),
            startServices: async () => async () => {},
          });
          started = true;
        }
        await restoreMemoryContractSession({
          actorId: actor.actor_id, receipt, spec, contractSlots: current.slots, selection,
          registry: provider.bindings, protectedPaths: protectedMemoryPaths(dataRoot, storage),
          getActor: id => next.client.actors.get(id), getGrants: id => next.client.resources.grants(id),
          authorize: async () => authorized() ? bindings : [],
          register: async (name, input, contractSlots) => {
            if (messageKey) {
              const current = (await next.client.actors.get(actor.actor_id)).actor;
              if (current.last_channel_seq !== actor.last_channel_seq || current.lease_epoch !== actor.lease_epoch ||
                  current.pause_requested || current.kill_requested) throw new Error("Recovery queue changed; the draft was not sent.");
            }
            if (!authorized()) throw new Error("Memory authorization changed before re-registering.");
            return next.client.harnesses.register(name, input, { contractSlots });
          },
        });
        ownedTemplates.add(template);
        connectorSessions.set(actor.actor_id, template);
        recoveredTemplates.add(template);
        recoveredProviders.set(receipt.resource, provider);
        return { recovered: true };
      } catch (error) {
        if (started) await provider?.close().catch(() => {});
        throw error;
      }
    } finally { restoringSession = false; }
  }

  async function assertSafeBacklog(actor: ActorRecord, key: string) {
    if (canRestoreOnSend(actor, [], key)) return;
    const endpoint = await kernel.getEndpoint();
    const client = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
    const seen = new Map<number, JournalEvent>();
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Recovery journal could not be verified.")), 2500);
        void client.journal.watch({ actor_id: actor.actor_id, from_seq: Math.max(0, actor.last_journal_seq - 128) }, {
          onEvent(event) {
            if (event.seq <= actor.last_journal_seq) seen.set(event.seq, event);
            if (event.seq >= actor.last_journal_seq) resolve();
          },
        }).catch(reject);
      });
    } finally { clearTimeout(timer); client.close(); }
    if (!canRestoreOnSend(actor, [...seen.values()].sort((a, b) => a.seq - b.seq), key)) {
      throw new Error("DUYA_RECOVERY_BACKLOG");
    }
  }

  type WsKernelClient = Awaited<ReturnType<typeof connectWsClient>>;
  // Reuse one WebSocket client per (wsUrl, token) across protected-session prompts instead of reconnecting per send.
  let protectedWsKey: string | undefined;
  let protectedWsPromise: Promise<WsKernelClient> | undefined;
  let protectedWsClient: WsKernelClient | undefined;

  function clearProtectedWsClient() {
    const prev = protectedWsClient;
    protectedWsKey = undefined;
    protectedWsPromise = undefined;
    protectedWsClient = undefined;
    prev?.close();
  }

  async function getProtectedWsClient(wsUrl: string, token: string): Promise<WsKernelClient> {
    const cacheKey = `${wsUrl}\0${token}`;
    if (protectedWsKey !== cacheKey) {
      clearProtectedWsClient();
      protectedWsKey = cacheKey;
    }
    if (!protectedWsPromise) {
      const pending = connectWsClient(wsUrl, { token }).then(
        (client) => {
          if (protectedWsPromise !== pending) {
            client.close();
            throw new Error("Protected Kernel WebSocket connection superseded.");
          }
          protectedWsClient = client;
          client.onClose(() => {
            if (protectedWsPromise === pending) {
              protectedWsKey = undefined;
              protectedWsPromise = undefined;
              protectedWsClient = undefined;
            }
          });
          return client;
        },
        (error) => {
          if (protectedWsPromise === pending) {
            protectedWsKey = undefined;
            protectedWsPromise = undefined;
            protectedWsClient = undefined;
          }
          throw error;
        },
      );
      protectedWsPromise = pending;
    }
    return protectedWsPromise;
  }

  async function sendProtectedSession(value: unknown) {
    const { actorId, key, payload } = record(value);
    if (typeof actorId !== "string" || !/^act_[a-z0-9]{12,50}$/iu.test(actorId) ||
        typeof key !== "string" || !/^desktop-send:[a-f0-9-]{36}$/u.test(key) ||
        record(payload).kind !== "user_msg" || JSON.stringify(payload).length > 512 * 1024) {
      throw new Error("Invalid protected message.");
    }
    const endpoint = await kernel.getEndpoint();
    if (!endpoint.localConnectorHost) throw new Error("The original local Kernel is required.");
    let client = await getProtectedWsClient(endpoint.wsUrl, endpoint.token);
    let actorReply: Awaited<ReturnType<WsKernelClient["actors"]["get"]>>;
    try {
      actorReply = await client.actors.get(actorId);
    } catch (error) {
      if (error instanceof Error && (error.message === "WebSocket is not open" || error.message === "client connection closed")) {
        clearProtectedWsClient();
        client = await getProtectedWsClient(endpoint.wsUrl, endpoint.token);
        actorReply = await client.actors.get(actorId);
      } else {
        throw error;
      }
    }
    const { actor } = actorReply;
    if (record(actor.metadata).protocol !== consumer.agent?.protocol.id || actor.parent_actor_id || actor.fork_source ||
        actor.harness_spec.type !== "template" || !/^duya-memory-[0-9a-f-]{36}$/u.test(actor.harness_spec.name) ||
        actor.environment?.environment.kind !== "local") throw new Error("Invalid protected session.");
    await resettingHost;
    if (!ownedTemplates.has(actor.harness_spec.name)) await recoverProtectedSession({actorId}, key);
    await client.channels.send({ actor_id: actorId, payload: payload as JsonValue, priority: "normal", idempotency_key: key });
    return { accepted: true, address: endpoint.wsUrl };
  }

  function operatorScopes(contributorsOnly = false) {
    const prefs = config();
    const scopes = new Map<string, { path?: string; scope: MemoryScope }>([["personal", { scope: userScope() }]]);
    const coding = memoryAuth(prefs, consumer.id);
    const readable = !contributorsOnly && coding.enabled === true && coding.readProjects === true &&
      coding.providerId === providerManifest.id && !disabled(prefs).includes(consumer.id);
    if (readable || projectAutomation(prefs)) {
      const paths = readable ? evidence().knownProjects(consumer.id) : evidence().workspaces();
      for (const path of paths) {
        try {
          if (workspacePath(path) === path) scopes.set(workspaceId(path), { path, scope: workspaceScope(path) });
        } catch { /* A moved or deleted folder cannot authorize a scope. */ }
      }
    }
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
      try { return active() && automatic(); } catch { return false; }
    },
    createSession,
    async operation(id: unknown, operation: unknown, payload: unknown) {
      if (typeof id === "string" && operation === "status" && projection.has(id)) {
        return { sessionEvidence: process.platform === "linux", projectProvider: providerManifest.id };
      }
      if (id === consumer.id && operation === "attach-app") {
        const { actorId, server } = record(payload);
        if (typeof actorId !== "string" || typeof server !== "string" || !/^duya-connection-[a-f0-9]{24}$/.test(server) ||
            !connectors || !host || !(await kernel.getEndpoint()).localConnectorHost) throw new Error("Invalid app request.");
        const template = connectorSessions.get(actorId);
        const { client } = host;
        const { actor } = await client.actors.get(actorId);
        if (!template || !ownedTemplates.has(template) || actor.harness_spec.type !== "template" ||
            actor.harness_spec.name !== template || actor.parent_actor_id || actor.fork_source ||
            actor.environment?.environment.kind !== "local" || actor.kill_requested) throw new Error("Unavailable session.");
        const plan = resolveContractBindings({ plugins: [consumer, providerManifest].map(manifest => ({
          manifest, pluginDir: "", source: "bundled" as const,
        })) }).plan;
        const base = buildAgentSessionGrants(consumer, plan).find(item => item.resource_pattern === "/ext/mcp/*");
        const paths = (await connectors.toolResources()).filter(path => path.startsWith("/ext/mcp/" + server + "/tools/"));
        if (!base || base.policy === "deny" || !paths.length) throw new Error("Unavailable app.");
        const { grants } = await client.resources.grants(actorId);
        for (const resource of paths) {
          // A change of session policy or a revoked grant must never be undone by a reconnect.
          if (grants.some(grant => grant.resource_pattern === resource)) continue;
          if (!ownedTemplates.has(template)) throw new Error("Session changed.");
          await client.resources.grant(actorId, { ...base, actions: ["call"], resource_pattern: resource });
        }
        return;
      }
      if (id === consumer.id && operation === "memory-progress") {
        if (!active() || !projectAutomation()) return "off";
        const jobs = [...operatorScopes(true).values()].flatMap(({ scope, path }) => {
          if (!path) return [];
          const current = store(scope);
          return [current.autoDream.status(Date.now(), policy(current.projectId))];
        });
        if (jobs.some(job => job.running)) return "running";
        if (jobs.some(job => job.pending_candidate_id)) return "review";
        if (latestError || jobs.some(job => ["model_unavailable", "failed", "backoff", "egress_not_approved"]
          .includes(job.last_decision ?? ""))) return "error";
        if (jobs.some(job => job.last_success_ms)) return "completed";
        return jobs.length ? "waiting" : "new";
      }
      if (id === consumer.id && operation === "memory-options") {
        const { host: next } = await ensure();
        const profiles = loadRegisteredProfiles(data());
        const preferred = projectAutomation()?.profile ?? reflection().modelProfile ?? "default";
        const options = [];
        for (const profile of profiles) {
          if (!profile || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(profile.id)) continue;
          const route = await resolveDreamModel(next.client, data(), profile.id).catch(() => undefined);
          if (!route?.available || !route.current()) continue;
          const { model, endpoint, localService, provider } = route.destination;
          options.push({ profile: profile.id, model, endpoint, provider, local: !!localService,
            approval: destinationApproval(allProjects, route.destination) });
        }
        return options.sort((a, b) => Number(b.profile === preferred) - Number(a.profile === preferred));
      }
      if (id === consumer.id && operation === "session-launch-blocker") {
        if (process.platform !== "linux" || !selectedMemory(consumer.id)) return null;
        const dataDir = data();
        const reason = protectedMcpBlocker(dataDir);
        if (!reason) return null;
        const servers = [...new Set(loadMcpServers(dataDir)
          .filter(server => server.enabled !== false && server.transport?.type === "stdio" &&
            server.transport.workspaceIsolation === undefined && !isWorkspaceCodegraph(server))
          .map(server => server.id))];
        return { reason, servers };
      }
      if (id === consumer.id && operation === "protected-session-send") return sendProtectedSession(payload);
      if (id === consumer.id && operation === "protected-session-recovery-status") {
        const target = await protectedActor(payload);
        return target ? { unavailable: true, recoverable: Boolean(selectedMemory(consumer.id) && readMemorySessionReceipt(target.actor.metadata)) } : null;
      }
      if (id === consumer.id && operation === "recover-protected-session") return recoverProtectedSession(payload);
      if (id === consumer.id && operation === "workspace-trust-status" && typeof payload === "string") {
        return workspaceTools.status(payload);
      }
      if (id === consumer.id && operation === "workspace-trust-decide") {
        const args = record(payload);
        if (typeof args.path !== "string" || typeof args.trust !== "boolean") throw new Error("Invalid workspace decision.");
        const decision = await workspaceTools.decide(args.path, args.trust);
        if (decision === "trusted") void kernel.getEndpoint().then(endpoint =>
          endpoint.localConnectorHost ? workspaceTools.prepare(args.path as string) : undefined).catch(() => {});
        return decision;
      }
      if (id === consumer.id && operation === "workspace-tool-health") {
        if ((await kernel.getEndpoint()).localConnectorHost) return workspaceTools.lastStatus(payload === "retry");
        return;
      }
      if (id === consumer.id && operation === "prepare-workspace-tools" && typeof payload === "string") {
        const endpoint = await kernel.getEndpoint();
        if (endpoint.localConnectorHost) return (await workspaceTools.prepare(payload))?.split("/")[3];
        return;
      }
      if (id === consumer.id && operation === "open-local-mcp-config") {
        const file = join(data(), "mcp.json");
        if (!lstatSync(file).isFile()) throw new Error("No local MCP configuration file.");
        const error = await shell.openPath(file);
        if (error) throw new Error(error);
        return;
      }
      if (id !== providerManifest.id) throw new Error("Unknown trusted plug-in service.");
      if (operation === "onboarding-status") return setupStatus();
      if (operation === "onboarding-preview") {
        const { host: next } = await ensure();
        const { workspace, replacesWorkspace, modelLabel, endpoint, local, approval, autoPublish } = await previewOnboarding(next, record(payload).workspace);
        return { workspace, replacesWorkspace, modelLabel, endpoint, local, approval, autoPublish };
      }
      if (["onboarding-start", "onboarding-pause", "onboarding-revoke"].includes(String(operation))) {
        return updateOnboarding(String(operation), payload);
      }
      if (operation === "status") {
        const enabled = active();
        const jobs = enabled && automatic() ? [...operatorScopes(true).values()].filter(scope => scope.path).map(({ path, scope }) => {
          const current = store(scope);
          const status = current.autoDream.status(Date.now(), policy(current.projectId));
          return { path, running: !!status.running, decision: status.last_decision, lastSuccess: status.last_success_ms };
        }) : [];
        return { enabled, projectMode: !!projectAutomation(), registered: !!running && enabled, automaticSupported: process.platform === "linux", jobs, error: latestError };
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
      if (!["list", "published-files", "published-file", "overview", "set-rule", "revoke-entry", "review", "approve", "reject", "history", "sources", "exclude-source", "preview-source"].includes(String(operation))) throw new Error("Unknown memory operation.");
      const args = record(payload);
      const scope = operatorScopes().get(typeof args.scopeId === "string" ? args.scopeId : "personal");
      if (!scope) throw new Error("The workspace is no longer authorized.");
      const current = store(scope.scope);
      if (operation === "overview") {
        const overview = current.publishedOverview();
        const now = Date.now();
        const job = scope.path ? current.autoDream.status(now, policy(current.projectId)) : undefined;
        return { ...overview, job: job && {
          enabled: job.enabled, running: Boolean(job.running), pending: Boolean(job.pending_candidate_id),
          outcome: job.last_outcome?.outcome, finished: job.last_outcome?.finished_ms, failure: job.last_outcome?.failure,
          nextCheck: job.enabled && !job.running && !job.pending_candidate_id && job.next_check_ms > now
            ? job.next_check_ms : undefined,
        } };
      }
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
      await closeRecoveredProviders();
      await infrastructure?.close();
      for (const name of ownedTemplates) await host?.client.harnesses.unregister(name).catch(() => {});
      ownedTemplates.clear(); connectorSessions.clear(); launches.clear(); releaseStores();
      clearProtectedWsClient();
      try { await workspaceTools.stop(); } finally { await host?.dispose(); }
      host = undefined; pendingHost = undefined; running = undefined; infrastructure = undefined;
    },
  };
}

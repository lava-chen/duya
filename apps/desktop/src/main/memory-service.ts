import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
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
import { ensureLocalHost, type LocalHostHandle } from "@duya/client/host";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { JsonValue } from "@duya-ai/protocol";
import type { createKernelHost } from "./kernel-host";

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
            if (!active()) { firstAuthorizedRevision++; void infrastructure?.reconcile([]).catch(() => {
              latestError = "Could not stop the memory provider.";
            }); }
          } catch { firstAuthorizedRevision++; void infrastructure?.reconcile([]).catch(() => {}); }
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
    if (auth.readPersonal !== true && auth.readWorkspace !== true) return null;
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
    if (!boundWorkspace && auth.readPersonal !== true) return null;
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
      const session = await createMemoryContractSession({
        registry: provider.bindings, resource: provider.resource, selection: { providerPluginId: providerManifest.id, slots },
        spec: isolated, environment, protectedPaths: [dataRoot, root()],
        grants: buildAgentSessionGrants(adapter, granted).filter(grant =>
          grant.resource_pattern === "/fs" || grant.resource_pattern.startsWith("/models/")).map(grant =>
          grant.resource_pattern === "/fs" && mountMode === "read_only" ? { ...grant, actions: ["read", "stat", "readdir"] } : grant),
        bindings,
        register: (name, spec, slots) => host.client.harnesses.register(name, spec, { contractSlots: slots }),
        unregister: name => host.client.harnesses.unregister(name),
        kill: id => host.client.actors.kill(id),
        spawn: (name, grants, receipt) => {
          if (!authorized()) throw new Error("Memory authorization changed before spawn.");
          // No renderer-provided mount, grant, executable, receipt or environment override crosses this boundary.
          return host.sessions.createSession({
            harnessSpec: { type: "template", name }, protocol: adapter.agent!.protocol.id,
            traits: [...adapter.agent!.protocol.traits ?? []],
            metadata: { duya_memory_session: JSON.parse(JSON.stringify(receipt)) as JsonValue },
            mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: mountMode }],
            environment, grants, idempotencyKey: launchKey,
          });
        },
      });
      ownedTemplates.add(session.template);
      return session.actor;
    })();
    launches.set(launchKey, task);
    void task.catch(() => { launches.delete(launchKey); });
    if (launches.size > 256) launches.delete(launches.keys().next().value!);
    return task;
  }

  function operatorScopes() {
    const prefs = config();
    const scopes = new Map<string, { path?: string; scope: MemoryScope }>([["personal", { scope: userScope() }]]);
    for (const adapter of adapters.values()) {
      const auth = memoryAuth(prefs, adapter.id);
      if (auth.enabled !== true || auth.providerId !== providerManifest.id || auth.readWorkspace !== true ||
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
    createSession,
    async operation(id: unknown, operation: unknown, payload: unknown) {
      if (id !== providerManifest.id) throw new Error("Unknown trusted plug-in service.");
      if (operation === "status") return { enabled: active(), registered: !!running && active(),
        automaticSupported: false, error: latestError };
      if (!active()) throw new Error("Enable the memory plugin before managing memories.");
      if (operation === "scopes") return [...operatorScopes()].map(([id, value]) => ({ id, path: value.path }));
      if (!["list", "set-rule", "revoke-entry"].includes(String(operation))) throw new Error("Unknown memory operation.");
      const args = record(payload);
      const scope = operatorScopes().get(typeof args.scopeId === "string" ? args.scopeId : "personal");
      if (!scope) throw new Error("The workspace is no longer authorized.");
      const current = store(scope.scope);
      if (operation === "list") return current.show().entries.slice(0, 250);
      if (operation === "set-rule" && typeof args.key === "string" && typeof args.value === "string") {
        return current.setRule(args.key, args.value);
      }
      if (operation === "revoke-entry" && typeof args.entryId === "string") return current.revokeEntry(args.entryId);
      throw new Error("Invalid memory operation payload.");
    },
    async stop() {
      generation++;
      if (timer) clearInterval(timer);
      await pendingHost?.catch(() => {});
      await infrastructure?.close();
      for (const name of ownedTemplates) await host?.client.harnesses.unregister(name).catch(() => {});
      ownedTemplates.clear(); launches.clear(); releaseStores();
      await host?.dispose();
      host = undefined; pendingHost = undefined; running = undefined; infrastructure = undefined;
    },
  };
}

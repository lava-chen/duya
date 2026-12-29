import { attachmentResolver } from "./attachment-store.js";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinProviders, ModelRuntime } from "@duya/ai";
import { MODEL_CONTEXT_SCHEMA_KEY, readModelContextLimits, resolvePromptCacheTtlMs } from "@duya/ai/catalog";
import { startModelProviderServer } from "@duya/ai/provider";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { ResourceDescriptor } from "@duya-ai/protocol";
import { FileAccountStore } from "./account-store.js";
import { FileCatalogCacheStore } from "./catalog-cache.js";
import {
  formatModelProfileLabel,
  resolvePersistedModelProfile,
  type RegisteredModelProfile,
} from "./config.js";

export interface EnsureModelProvidersOptions {
  client: KernelClient;
  dataDir: string;
  profiles: RegisteredModelProfile[];
  runtime?: ModelRuntime;
  prefix?: string;
  ephemeral?: boolean;
  fetchImpl?: typeof fetch;
  /** Trusted packaged Host override. Generic CLI keeps the normal Node module worker. */
  workerLaunch?: { readonly program: string; readonly entrypoint: string; readonly env: NodeJS.ProcessEnv };
}

export interface ModelProvidersHandle {
  readonly prefix: string;
  readonly socketPath: string | null;
  stop(): Promise<void>;
}

export function createHostModelRuntime(dataDir: string): ModelRuntime {
  return new ModelRuntime(new FileAccountStore(dataDir), builtinProviders, {
    catalogStore: new FileCatalogCacheStore(dataDir),
  });
}

async function buildDescriptors(
  prefix: string,
  profiles: RegisteredModelProfile[],
  runtime: ModelRuntime,
): Promise<ResourceDescriptor[]> {
  return Promise.all(profiles.map(async (p) => {
    const label = formatModelProfileLabel(p);
    const spec = await runtime.resolveModelSpec("accountId" in p ? p : {
      providerId: p.providerId ?? p.protocol,
      modelId: p.upstreamModel,
      baseUrlOverride: p.baseUrl,
    });
    const limits = {
      contextWindow: ("accountId" in p ? undefined : p.contextWindow) ?? spec.capabilities?.contextWindow,
      maxOutputTokens: spec.capabilities?.maxOutputTokens,
      // Provider cache retention (e.g. DeepSeek's multi-hour disk cache) so the
      // agent can time opportunistic compaction against the real TTL instead
      // of assuming the 5-minute default for every provider.
      cacheTtlMs: resolvePromptCacheTtlMs(
        "accountId" in p ? p.providerId : p.providerId ?? p.protocol,
        spec.capabilities?.promptCacheTtlMs,
      ),
    };
    // A stable revision lets a Harness detect replacement of a profile while a
    // call is outstanding. Publish no account configuration or credentials.
    const publicProfile = { ...p };
    if ("apiKey" in publicProfile) delete publicProfile.apiKey;
    const revision = createHash("sha256").update(JSON.stringify(publicProfile)).digest("hex");
    return {
      resource: `${prefix}${p.id}`,
      action: "complete",
      description: `${label.protocol} model completion (${label.upstreamModel})`,
      args_schema: {
        type: "object",
        "x-duya-model-binding": `${label.protocol}:${label.upstreamModel}:${revision}`,
        [MODEL_CONTEXT_SCHEMA_KEY]: {
          ...(limits.contextWindow !== undefined ? { contextWindow: limits.contextWindow } : {}),
          ...(limits.maxOutputTokens !== undefined ? { maxOutputTokens: limits.maxOutputTokens } : {}),
          ...(limits.cacheTtlMs !== undefined ? { cacheTtlMs: limits.cacheTtlMs } : {}),
        },
        properties: {
          system: { type: "string" },
          messages: { type: "array" },
          tools: { type: "array" },
          maxTokens: { type: "integer" },
          temperature: { type: "number" },
        },
      },
      result_schema: null,
      side_effect: false,
      fast_path: false,
    };
  }));
}

/** Privileged application input only, never a renderer or account preference. */
export interface PackagedModelWorkerLaunch {
  readonly program: string;
  readonly entrypoint: string;
}

const startingPackagedWorkers = new Map<string, Promise<void>>();

async function ensurePackagedModelWorker(
  dataDir: string, socketPath: string, worker: PackagedModelWorkerLaunch,
): Promise<void> {
  if (!path.isAbsolute(worker.program) || !path.isAbsolute(worker.entrypoint) ||
      !fs.lstatSync(worker.entrypoint, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Packaged model Provider worker is not a regular file at the expected absolute path.");
  }
  // A local CLI can already own the shared model service. Do not replace its
  // socket or signal a PID from metadata here.
  if (await providerSocketResponds(socketPath)) return;
  const existing = startingPackagedWorkers.get(socketPath);
  if (existing) return existing;
  const starting = (async () => {
    // Running the exact packaged executable as Node avoids shell/path lookup and
    // dependence on an installed Node. Do not propagate Node injection switches
    // or Desktop connector secrets to the model worker.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("ELECTRON_") || key.startsWith("NODE_") ||
          key === "DUYA_KERNEL_WS_TOKEN" || key === "DUYA_GITHUB_MCP_CLIENT_ID" ||
          key === "DUYA_GITHUB_MCP_CLIENT_SECRET") delete env[key];
    }
    const child = spawn(worker.program, [worker.entrypoint], {
      detached: true,
      stdio: "ignore",
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: "1",
        DUYA_PROVIDER_CONFIG_JSON: JSON.stringify({
          dataDir, socketPath, prefix: "/models/", profiles: [], preserveExistingSocket: true,
          workerMtimeMs: getWorkerMtimeMs(worker.entrypoint),
        }),
      },
    });
    let earlyFailure: Error | undefined;
    child.once("error", error => { earlyFailure = new Error("Could not start the packaged model Provider.", { cause: error }); });
    child.once("exit", () => { earlyFailure ??= new Error("The packaged model Provider exited before readiness."); });
    child.unref();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (earlyFailure) throw earlyFailure;
      if (await providerSocketResponds(socketPath)) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    throw new Error("Timed out waiting for the packaged model Provider.");
  })();
  startingPackagedWorkers.set(socketPath, starting);
  try { await starting; }
  finally { startingPackagedWorkers.delete(socketPath); }
}

export async function mountPersistedModelProfile(
  client: KernelClient, dataDir: string, id: string, runtime = createHostModelRuntime(dataDir),
  worker?: PackagedModelWorkerLaunch,
): Promise<void> {
  const profile = resolvePersistedModelProfile(dataDir, id);
  if (!profile || id === "default") throw new Error(`Unknown session model profile: ${id}`);
  const [descriptor] = await buildDescriptors("/models/", [profile], runtime);
  if (!descriptor) throw new Error("Cannot describe the selected model");
  const socketPath = path.join(dataDir, "model-provider.sock");
  if (worker) await ensurePackagedModelWorker(dataDir, socketPath, worker);
  if (!await providerSocketResponds(socketPath)) throw new Error("The local model service is not running. Reconnect to the local Kernel and retry.");
  await client.resources.registerProvider({
    prefix: "/models/",
    endpoint: { type: "unix_socket", path: socketPath },
    descriptors: [descriptor],
  });
}

function inspectMountedProfiles(
  resources: ReadonlyArray<ResourceDescriptor>,
  expected: ResourceDescriptor[],
): { hasAny: boolean; matches: boolean } {
  const byResource = new Map(resources.map((r) => [r.resource, r]));
  const matches = expected.every((desc) => {
    const existing = byResource.get(desc.resource);
    if (!existing || existing.description !== desc.description) return false;
    const currentLimits = readModelContextLimits(existing.args_schema);
    const expectedLimits = readModelContextLimits(desc.args_schema);
    return currentLimits.contextWindow === expectedLimits.contextWindow &&
      currentLimits.maxOutputTokens === expectedLimits.maxOutputTokens &&
      currentLimits.cacheTtlMs === expectedLimits.cacheTtlMs;
  });
  return { hasAny: resources.length > 0, matches };
}

function getWorkerMtimeMs(workerPath: string): number {
  try {
    return fs.statSync(workerPath).mtimeMs;
  } catch {
    return 0;
  }
}

function isDetachedWorkerCurrent(dataDir: string, workerPath: string): boolean {
  const metaPath = path.join(dataDir, "model-provider.json");
  // When no pid metadata exists (e.g. an ephemeral in-process host in E2E), rely on descriptor match.
  if (!fs.existsSync(metaPath)) return true;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      pid?: number;
      workerMtimeMs?: number;
    };
    if (typeof raw.pid !== "number" || typeof raw.workerMtimeMs !== "number") {
      return false;
    }
    if (Math.abs(raw.workerMtimeMs - getWorkerMtimeMs(workerPath)) > 1) {
      return false;
    }
    process.kill(raw.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopStaleWorkerProcess(dataDir: string): void {
  const metaPath = path.join(dataDir, "model-provider.json");
  try {
    if (fs.existsSync(metaPath)) {
      const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { pid?: number };
      if (typeof raw.pid === "number" && raw.pid !== process.pid) {
        try {
          process.kill(raw.pid, "SIGTERM");
        } catch {
          // Process already exited.
        }
      }
      fs.rmSync(metaPath, { force: true });
    }
  } catch {
    // Ignore stale metadata cleanup failure.
  }
}

function providerSocketResponds(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(socketPath);
    const done = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let pollMs = 5;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, remaining)));
    pollMs = Math.min(pollMs * 2, 30);
  }
  if (fs.existsSync(filePath)) return;
  throw new Error(`Timed out waiting for provider socket: ${filePath}`);
}

/**
 * Probes `/models/` before spawning/registering to prevent `PROVIDER_CONFLICT`
 * across concurrent CLI invocations, and runs the shared provider detached
 * alongside `duya-kerneld` for non-ephemeral sessions (R6).
 */
export async function ensureModelProviders(
  options: EnsureModelProvidersOptions,
): Promise<ModelProvidersHandle> {
  const rawPrefix = options.prefix ?? "/models/";
  const prefix = rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`;
  const useLocal = Boolean(options.ephemeral || options.fetchImpl || options.runtime);
  const workerPath = options.workerLaunch?.entrypoint ?? path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "provider-worker.js",
  );

  const runtime = options.runtime ?? createHostModelRuntime(options.dataDir);
  const socketPath = path.join(options.dataDir, "model-provider.sock");
  // Overlap descriptor resolution, Kernel listing, and socket probe so warm reuse takes one round-trip.
  const [descriptors, { resources }, socketReady] = await Promise.all([
    buildDescriptors(prefix, options.profiles, runtime),
    options.client.resources.list(prefix),
    providerSocketResponds(socketPath),
  ]);
  const mounted = inspectMountedProfiles(resources, descriptors);
  const workerCurrent = useLocal || isDetachedWorkerCurrent(options.dataDir, workerPath);
  if (mounted.matches && workerCurrent && socketReady) {
    return {
      prefix,
      socketPath: null,
      async stop() {},
    };
  }

  // Replace stale or mismatched `/models/` provider registration (e.g. old detached worker).
  if (mounted.hasAny) {
    await options.client.resources.unregisterProvider(prefix).catch(() => {});
  }
  if (!useLocal) {
    stopStaleWorkerProcess(options.dataDir);
  }

  let stopLocal: (() => Promise<void>) | null = null;

  if (useLocal) {
    const server = await startModelProviderServer({
      socketPath,
      prefix,
      profiles: options.profiles,
      runtime,
      resolveProfile: (id) =>
        options.profiles.find((p) => p.id === id) ??
        resolvePersistedModelProfile(options.dataDir, id),
      resolveAttachment: attachmentResolver(options.dataDir),
      fetchImpl: options.fetchImpl,
    });
    stopLocal = () => server.close();
  } else {
    if (options.workerLaunch && (!path.isAbsolute(workerPath) || !fs.lstatSync(workerPath).isFile())) {
      throw new Error("Packaged model Provider worker is not a regular file");
    }
    const child = spawn(options.workerLaunch?.program ?? process.execPath, [workerPath], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ...options.workerLaunch?.env,
        DUYA_PROVIDER_CONFIG_JSON: JSON.stringify({
          dataDir: options.dataDir,
          socketPath,
          prefix,
          profiles: options.profiles,
          workerMtimeMs: getWorkerMtimeMs(workerPath),
        }),
      },
    });
    const ready = waitForFile(socketPath);
    const failed = new Promise<never>((_, reject) => {
      child.once("error", error => reject(Object.assign(new Error("Model Provider process failed to start"), { cause: error })));
      child.once("exit", () => reject(new Error("Model Provider process exited before readiness")));
    });
    child.unref();
    await Promise.race([ready, failed]);
  }

  try {
    await options.client.resources.registerProvider({
      prefix,
      endpoint: { type: "unix_socket", path: socketPath },
      descriptors,
    });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === "PROVIDER_CONFLICT" || String(err).includes("PROVIDER_CONFLICT")) {
      if (stopLocal) await stopLocal().catch(() => {});
      const [{ resources: retryResources }, retrySocketReady] = await Promise.all([
        options.client.resources.list(prefix),
        providerSocketResponds(socketPath),
      ]);
      const retryMounted = inspectMountedProfiles(retryResources, descriptors);
      if (retryMounted.matches && retrySocketReady) {
        return {
          prefix,
          socketPath: null,
          async stop() {},
        };
      }
    }
    if (stopLocal) await stopLocal().catch(() => {});
    throw err;
  }

  return {
    prefix,
    socketPath,
    async stop() {
      if (!options.ephemeral) return;
      await options.client.resources.unregisterProvider(prefix).catch(() => {});
      if (stopLocal) await stopLocal().catch(() => {});
    },
  };
}

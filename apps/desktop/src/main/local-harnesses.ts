import { connectClient, type KernelClient } from "@duya-ai/client-sdk";
import { ensureModelProviders, loadModelProfiles } from "@duya/client/host";
import {
  inspectHarnessInstallCandidate,
  installLocalHarness,
  setLocalHarnessEnabled,
  syncLocalHarnessesToKernel,
  uninstallLocalHarness,
  type HarnessRegistryClient,
  type LocalHarnessInspection,
  type LocalHarnessMutationResult,
  type SyncLocalHarnessesResult,
} from "@duya/plugin/node";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveDesktopNodeRuntime } from "./node-runtime";
import { resolveProviderWorkerLaunch } from "./provider-worker-launch";

export interface LocalHarnessKernelTarget {
  localSocketPath(): string;
  localPluginDataDir(): string;
}

export interface LocalHarnessManagerAdapter {
  inspectHarnessInstallCandidate: typeof inspectHarnessInstallCandidate;
  installLocalHarness: typeof installLocalHarness;
  uninstallLocalHarness: typeof uninstallLocalHarness;
  setLocalHarnessEnabled: typeof setLocalHarnessEnabled;
  syncLocalHarnessesToKernel: typeof syncLocalHarnessesToKernel;
}

export interface DesktopLocalHarnessesOptions {
  readonly isPackaged?: boolean;
  readonly resourcesPath?: string;
  readonly execPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly bundledPluginDirs?: readonly string[];
  readonly connectClient?: typeof connectClient;
  readonly ensureModelProviders?: typeof ensureModelProviders;
  readonly loadModelProfiles?: typeof loadModelProfiles;
  readonly manager?: LocalHarnessManagerAdapter;
}

const defaultManager: LocalHarnessManagerAdapter = {
  inspectHarnessInstallCandidate,
  installLocalHarness,
  uninstallLocalHarness,
  setLocalHarnessEnabled,
  syncLocalHarnessesToKernel,
};

function defaultIsPackaged(): boolean {
  if (!process.versions.electron) return false;
  try {
    // Lazily access Electron's app state so non-Electron unit tests avoid loading Electron.
    const electron = require("electron") as { app?: { isPackaged?: boolean } };
    return Boolean(electron.app?.isPackaged);
  } catch {
    return false;
  }
}

function toRegistryClient(client: KernelClient): HarnessRegistryClient {
  return {
    register: (name, spec, opts) => client.harnesses.register(name, spec, opts),
    unregister: (name) => client.harnesses.unregister(name),
  };
}

function isSocketUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

export function desktopLocalHarnesses(
  kernel: LocalHarnessKernelTarget,
  options: DesktopLocalHarnessesOptions = {},
) {
  const isPackaged = options.isPackaged ?? defaultIsPackaged();
  const resourcesPath = options.resourcesPath ?? process.resourcesPath;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const connect = options.connectClient ?? connectClient;
  const mountProviders = options.ensureModelProviders ?? ensureModelProviders;
  const readProfiles = options.loadModelProfiles ?? loadModelProfiles;
  const manager = options.manager ?? defaultManager;

  const packagedPluginsDir = isPackaged && resourcesPath
    ? join(resourcesPath, "bundled-plugins")
    : undefined;
  const bundledPluginDirs = [
    ...new Set([
      ...(packagedPluginsDir && existsSync(packagedPluginsDir) ? [packagedPluginsDir] : []),
      ...(options.bundledPluginDirs ?? []),
    ]),
  ];
  const runtime = resolveDesktopNodeRuntime({ isPackaged, execPath, env });
  // Both the packaged and unpackaged Electron main bundles use the same
  // build-generated standalone POSIX worker, never renderer-supplied paths.
  const workerLaunch = resolveProviderWorkerLaunch({
    platform: process.platform, isPackaged, resourcesPath, desktopBundleDir: __dirname, runtime,
  });

  const registeredTemplates = new Set<string>();
  let bootstrappedSocket: string | undefined;
  let pendingBootstrap: Promise<SyncLocalHarnessesResult> | undefined;
  let pendingSocket: string | undefined;
  let generation = 0;

  function applyMutationTemplates(result: LocalHarnessMutationResult): void {
    for (const name of result.unregistered) registeredTemplates.delete(name);
    for (const name of result.registered) registeredTemplates.add(name);
  }

  function replaceTemplates(result: SyncLocalHarnessesResult): void {
    registeredTemplates.clear();
    for (const name of result.registered) registeredTemplates.add(name);
  }

  async function withOptionalClient<T>(
    fn: (client: KernelClient | undefined) => Promise<T>,
  ): Promise<T> {
    let socketPath: string;
    try {
      socketPath = kernel.localSocketPath();
    } catch {
      return fn(undefined);
    }
    let client: KernelClient;
    try {
      client = await connect(socketPath);
    } catch (error) {
      if (isSocketUnavailable(error)) return fn(undefined);
      throw error;
    }
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  }

  async function syncOnSocket(socketPath: string, expectedGeneration: number): Promise<SyncLocalHarnessesResult> {
    const dataDir = kernel.localPluginDataDir();
    const client = await connect(socketPath);
    try {
      const result = await manager.syncLocalHarnessesToKernel({
        client: toRegistryClient(client),
        dataDir,
        bundledPluginDirs,
        nodeProgram: runtime.program,
        nodeEnv: runtime.env,
        previousTemplateNames: new Set(registeredTemplates),
      });
      if (generation === expectedGeneration) {
        replaceTemplates(result);
        bootstrappedSocket = socketPath;
      }
      return result;
    } finally {
      client.close();
    }
  }

  function bootstrap(): Promise<SyncLocalHarnessesResult> {
    const socketPath = kernel.localSocketPath();
    if (bootstrappedSocket === socketPath) {
      return Promise.resolve({
        registered: [...registeredTemplates],
        unregistered: [],
        defaultHarnessName: null,
        diagnostics: [],
      });
    }
    if (pendingBootstrap && pendingSocket === socketPath) {
      return pendingBootstrap;
    }
    const expectedGeneration = generation;
    const dataDir = kernel.localPluginDataDir();
    const task = (async (): Promise<SyncLocalHarnessesResult> => {
      const client = await connect(socketPath);
      try {
        try {
          const profiles = readProfiles(dataDir);
          if (profiles.length > 0) {
            // Non-ephemeral provider mounts over UDS so it survives client.close().
            await mountProviders({ client, dataDir, profiles, ...(workerLaunch ? { workerLaunch } : {}) });
          }
        } catch {
          // Missing or unconfigured model profiles must not block local harness bootstrap.
        }
        const result = await manager.syncLocalHarnessesToKernel({
          client: toRegistryClient(client),
          dataDir,
          bundledPluginDirs,
          nodeProgram: runtime.program,
          nodeEnv: runtime.env,
          previousTemplateNames: new Set(registeredTemplates),
        });
        if (generation === expectedGeneration) {
          replaceTemplates(result);
          bootstrappedSocket = socketPath;
        }
        return result;
      } finally {
        client.close();
      }
    })();
    pendingBootstrap = task;
    pendingSocket = socketPath;
    void task.finally(() => {
      if (pendingBootstrap === task) {
        pendingBootstrap = undefined;
        pendingSocket = undefined;
      }
    });
    return task;
  }

  async function inspect(sourceDir: string): Promise<LocalHarnessInspection> {
    return manager.inspectHarnessInstallCandidate(sourceDir);
  }

  async function install(sourceDir: string): Promise<LocalHarnessMutationResult> {
    const dataDir = kernel.localPluginDataDir();
    return withOptionalClient(async (client) => {
      const result = await manager.installLocalHarness({
        dataDir,
        bundledPluginDirs,
        sourceDir,
        trust: true,
        client: client ? toRegistryClient(client) : undefined,
        nodeProgram: runtime.program,
        nodeEnv: runtime.env,
      });
      if (client) applyMutationTemplates(result);
      return result;
    });
  }

  async function uninstall(id: string): Promise<LocalHarnessMutationResult> {
    const dataDir = kernel.localPluginDataDir();
    return withOptionalClient(async (client) => {
      const result = await manager.uninstallLocalHarness({
        dataDir,
        bundledPluginDirs,
        id,
        client: client ? toRegistryClient(client) : undefined,
        nodeProgram: runtime.program,
        nodeEnv: runtime.env,
      });
      if (client) applyMutationTemplates(result);
      return result;
    });
  }

  async function setEnabled(id: string, enabled: boolean): Promise<LocalHarnessMutationResult> {
    const dataDir = kernel.localPluginDataDir();
    return withOptionalClient(async (client) => {
      const result = await manager.setLocalHarnessEnabled({
        dataDir,
        bundledPluginDirs,
        id,
        enabled,
        client: client ? toRegistryClient(client) : undefined,
        nodeProgram: runtime.program,
        nodeEnv: runtime.env,
      });
      if (client) applyMutationTemplates(result);
      return result;
    });
  }

  async function sync(): Promise<SyncLocalHarnessesResult> {
    const socketPath = kernel.localSocketPath();
    return syncOnSocket(socketPath, generation);
  }

  function reset(): void {
    generation += 1;
    bootstrappedSocket = undefined;
    pendingBootstrap = undefined;
    pendingSocket = undefined;
    registeredTemplates.clear();
  }

  return {
    bootstrap,
    inspect,
    install,
    uninstall,
    setEnabled,
    sync,
    reset,
  };
}

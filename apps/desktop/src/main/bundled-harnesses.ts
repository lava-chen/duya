import { connectClient } from "@duya-ai/client-sdk";
import {
  discoverLocalPlugins,
  inspectLocalHarnessArtifact,
  resolveActiveHarnessRegistrations,
  resolvePluginEntryPath,
} from "@duya/plugin/node";
import { resolveContractBindings } from "@duya/plugin";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelEndpoint } from "../shared/ipc-contract";

type BundledKernel = {
  localSocketPath(): string;
  localPluginDataDir(): string;
};

export function packagedHarnessRegistrations(resources: string, dataDir: string, executable: string) {
  const root = join(resources, "bundled-plugins");
  if (!lstatSync(root).isDirectory()) throw new Error("Invalid packaged Harness directory");
  const indexPath = join(root, "index.json");
  const indexStat = lstatSync(indexPath);
  if (!indexStat.isFile() || indexStat.size > 64 * 1024) throw new Error("Invalid packaged Harness index");
  const index: unknown = JSON.parse(readFileSync(indexPath, "utf8"));
  if (!Array.isArray(index) || index.length === 0 || index.length > 32) throw new Error("Invalid packaged Harness index");
  const approved = new Map<string, string>();
  const ids = new Set<string>(), names = new Set<string>();
  for (const row of index) {
    if (!row || typeof row.directory !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(row.directory)) {
      throw new Error("Invalid packaged Harness directory entry");
    }
    const directory = join(root, row.directory);
    const { manifest, integrity } = inspectLocalHarnessArtifact(directory);
    const agent = manifest.agent;
    if (!agent || agent.entrypoint.program !== "node" ||
        row.id !== manifest.id || row.version !== manifest.version ||
        row.harnessName !== agent.harnessName || row.protocol !== agent.protocol.id ||
        row.integrity !== integrity || approved.has(directory) || ids.has(manifest.id) || names.has(row.harnessName)) {
      throw new Error("Packaged Harness index does not match its artifact");
    }
    approved.set(directory, integrity);
    ids.add(manifest.id);
    names.add(row.harnessName);
  }
  const { plugins, config, diagnostics } = discoverLocalPlugins({
    dataDir,
    pluginDirs: [...approved.keys()].map(dir => ({ dir, source: "bundled" })),
  });
  if (diagnostics.some(item => item.code === "INVALID_PLUGIN_CONFIG")) {
    throw new Error("Cannot apply bundled Harness preferences");
  }
  if (plugins.length !== approved.size) throw new Error("Packaged Harness manifest was not discovered");
  const resolution = resolveContractBindings({
    plugins, config, resolveEntryPath: resolvePluginEntryPath,
    isExecutionAuthorized: plugin => approved.has(plugin.pluginDir) &&
      inspectLocalHarnessArtifact(plugin.pluginDir).integrity === approved.get(plugin.pluginDir),
  });
  return resolveActiveHarnessRegistrations({ plugins, resolution, nodeProgram: executable }).map(row => ({
    ...row,
    spec: { ...row.spec, env: { ...row.spec.env, ELECTRON_RUN_AS_NODE: "1" } },
  }));
}

export function packagedHarnessBootstrap(
  kernel: BundledKernel,
  options: { packaged: boolean; resources: string; executable: string; connect?: typeof connectClient },
) {
  const connect = options.connect ?? connectClient;
  // The owned Kernel returns the same endpoint object until it restarts.
  let registered: WeakMap<KernelEndpoint, Promise<void>> = new WeakMap();
  return {
    async prepare(endpoint: KernelEndpoint) {
      if (!options.packaged || endpoint.mode !== "embedded" || endpoint.localConnectorHost !== true) return;
      const pending = registered.get(endpoint);
      if (pending) return pending;
      const task = (async () => {
        const rows = packagedHarnessRegistrations(options.resources, kernel.localPluginDataDir(), options.executable);
        if (!rows.length) return;
        const client = await connect(kernel.localSocketPath());
        try {
          for (const row of rows) {
            await client.harnesses.register(row.name, row.spec, { contractSlots: row.contractSlots });
          }
        } finally { client.close(); }
      })();
      registered.set(endpoint, task);
      try { await task; }
      catch (error) { registered.delete(endpoint); throw error; }
    },
    reset() { registered = new WeakMap(); },
  };
}

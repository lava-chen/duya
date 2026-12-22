import path from "node:path";
import { connectClient } from "@duya-ai/client-sdk";
import {
  installLocalHarness,
  setLocalHarnessEnabled,
  uninstallLocalHarness,
  type HarnessRegistryClient,
} from "@duya/plugin/node";

interface LocalHarnessOptions {
  dataDir: string;
  bundledPluginDirs: readonly string[];
}

const actions = ["install-local", "enable", "disable", "uninstall"];
const isUnavailableSocket = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ECONNREFUSED";
};

export function isLocalHarnessCommand(action?: string): boolean {
  return action !== undefined && actions.includes(action);
}

async function withOptionalKernelRegistry<T>(
  dataDir: string,
  run: (registry: HarnessRegistryClient | undefined) => Promise<T>,
): Promise<T> {
  const socket = process.env.DUYA_KERNEL_SOCKET || path.join(dataDir, "kernel.sock");
  const client = await connectClient(socket).catch(error => {
    if (isUnavailableSocket(error)) return undefined;
    throw error;
  });
  if (!client) return run(undefined);
  try {
    return await run({
      register: (name, spec, opts) => client.harnesses.register(name, spec, opts),
      unregister: (name) => client.harnesses.unregister(name),
    });
  } finally {
    client.close();
  }
}

export async function runLocalHarnessCommand({ dataDir, bundledPluginDirs }: LocalHarnessOptions, argv: string[]) {
  const [action, argument, option, ...extra] = argv;
  if (!argument || extra.length || (action === "install-local" ? option !== "--trust" : option !== undefined)) {
    throw new Error("Usage: duya plugin install-local <artifact-directory> --trust | enable <id> | disable <id> | uninstall <id>");
  }
  if (process.env.DUYA_KERNEL_WS_URL?.trim()) throw new Error("Local Harness management requires a local Kernel.");

  const result = await withOptionalKernelRegistry(dataDir, async client => {
    if (action === "install-local") {
      return installLocalHarness({
        dataDir,
        bundledPluginDirs,
        sourceDir: argument,
        trust: true,
        client,
      });
    }
    if (action === "uninstall") {
      return uninstallLocalHarness({
        dataDir,
        bundledPluginDirs,
        id: argument,
        client,
      });
    }
    return setLocalHarnessEnabled({
      dataDir,
      bundledPluginDirs,
      id: argument,
      enabled: action === "enable",
      client,
    });
  });

  process.stdout.write(result.message + "\n");
}

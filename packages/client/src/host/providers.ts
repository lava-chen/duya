import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProfileConfig } from "@duya/ai";
import { startModelProviderServer } from "@duya/ai/provider";
import type { KernelClient } from "@duya/client-sdk";
import type { ResourceDescriptor } from "@duya/protocol";

export interface EnsureModelProvidersOptions {
  client: KernelClient;
  dataDir: string;
  profiles: ModelProfileConfig[];
  prefix?: string;
  ephemeral?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ModelProvidersHandle {
  readonly prefix: string;
  readonly socketPath: string | null;
  stop(): Promise<void>;
}

function buildDescriptors(prefix: string, profiles: ModelProfileConfig[]): ResourceDescriptor[] {
  return profiles.map((p) => ({
    resource: `${prefix}${p.id}`,
    action: "complete",
    description: `${p.protocol} model completion (${p.upstreamModel})`,
    args_schema: {
      type: "object",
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
  }));
}

async function hasAllProfilesMounted(
  client: KernelClient,
  prefix: string,
  profiles: ModelProfileConfig[],
): Promise<boolean> {
  const { resources } = await client.resources.list(prefix);
  const available = new Set(resources.map((r) => r.resource));
  return profiles.every((p) => available.has(`${prefix}${p.id}`));
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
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

  if (await hasAllProfilesMounted(options.client, prefix, options.profiles)) {
    return {
      prefix,
      socketPath: null,
      async stop() {},
    };
  }

  const socketPath = path.join(options.dataDir, "model-provider.sock");
  let stopLocal: (() => Promise<void>) | null = null;

  if (options.ephemeral || options.fetchImpl) {
    const server = await startModelProviderServer({
      socketPath,
      prefix,
      profiles: options.profiles,
      fetchImpl: options.fetchImpl,
    });
    stopLocal = () => server.close();
  } else {
    const workerPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "provider-worker.js",
    );
    const child = spawn(process.execPath, [workerPath], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        DUYA_PROVIDER_CONFIG_JSON: JSON.stringify({
          socketPath,
          prefix,
          profiles: options.profiles,
        }),
      },
    });
    child.unref();
    await waitForFile(socketPath);
  }

  try {
    await options.client.resources.registerProvider({
      prefix,
      endpoint: { type: "unix_socket", path: socketPath },
      descriptors: buildDescriptors(prefix, options.profiles),
    });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === "PROVIDER_CONFLICT" || String(err).includes("PROVIDER_CONFLICT")) {
      if (stopLocal) await stopLocal().catch(() => {});
      if (await hasAllProfilesMounted(options.client, prefix, options.profiles)) {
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

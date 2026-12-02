import {
  DEFAULT_CODING_HARNESS_NAME,
  resolveCodingAgentBin,
  resolveCodingAgentHarness,
} from "@duya/agent-coding";
import type { ModelRuntime } from "@duya/ai";
import { connectClient, type KernelClient } from "@duya/client-sdk";
import type {
  McpDescriptorCache,
  McpRuntimeServerSpec,
  McpSecretResolver,
  McpTrustStore,
} from "@duya/mcp";
import { DuyaSessionClient } from "../core/session.js";
import {
  defaultDataDir,
  loadMcpServers,
  loadModelProfiles,
  type RegisteredModelProfile,
} from "./config.js";
import { ensureKernelDaemon } from "./daemon.js";
import { ensureMcpProviders, type McpHostHandle } from "./mcp.js";
import { ensureModelProviders } from "./providers.js";

export interface HarnessCommandRegistration {
  readonly name: string;
  readonly spec: {
    readonly type: "command";
    readonly program: string;
    readonly args: string[];
    readonly cwd: string | null;
    readonly env: Record<string, string>;
  };
}

export interface EnsureLocalHostOptions {
  dataDir?: string;
  socketPath?: string;
  wsListen?: string;
  sandbox?: "enforce" | "best-effort" | "disabled";
  durability?: "full" | "normal";
  profiles?: RegisteredModelProfile[];
  runtime?: ModelRuntime;
  harnessIdleMs?: number;
  /** Additional or custom harness registrations to mount on the local Kernel. */
  harnesses?: HarnessCommandRegistration[];
  /**
   * Registers `@duya/agent-coding` as the default harness (`duya-coding`).
   * Set to `false` to skip automatic registration when supplying custom harnesses only.
   */
  registerDefaultHarness?: boolean;
  /** Isolated test mode: tears down spawned daemon & providers on `dispose()`. */
  ephemeral?: boolean;
  fetchImpl?: typeof fetch;
  /** Optional MCP servers to mount under `/ext/mcp/<serverId>/` (overrides `<dataDir>/mcp.json`). */
  mcpServers?: ReadonlyArray<McpRuntimeServerSpec>;
  /** Start the embedded MCP provider even when no initial servers are configured (e.g. for dynamic plugins). */
  enableMcp?: boolean;
  mcpTrustStore?: McpTrustStore;
  mcpDescriptorCache?: McpDescriptorCache;
  mcpSecretResolver?: McpSecretResolver;
}

export interface LocalHostHandle {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly client: KernelClient;
  readonly sessions: DuyaSessionClient;
  readonly profiles: RegisteredModelProfile[];
  readonly codingHarnessName: string;
  readonly registeredHarnesses: readonly string[];
  readonly mcp: McpHostHandle | null;
  dispose(): Promise<void>;
}

/**
 * Resolves the executable path of the default `@duya/agent-coding` harness.
 */
export function resolveCodingHarnessBin(): string {
  return resolveCodingAgentBin();
}

/**
 * Ensures the local `duya-kerneld` daemon, shared `@duya/ai/provider`, and
 * configured harness templates (defaulting to `@duya/agent-coding`) are running
 * and registered (R6).
 */
export async function ensureLocalHost(
  options: EnsureLocalHostOptions = {},
): Promise<LocalHostHandle> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const profiles = options.profiles ?? loadModelProfiles(dataDir);
  const daemon = await ensureKernelDaemon({
    dataDir,
    socketPath: options.socketPath,
    wsListen: options.wsListen,
    sandbox: options.sandbox,
    durability: options.durability,
    ephemeral: options.ephemeral,
  });

  const client = await connectClient(daemon.socketPath);
  const providers = await ensureModelProviders({
    client,
    dataDir,
    profiles,
    runtime: options.runtime,
    ephemeral: options.ephemeral,
    fetchImpl: options.fetchImpl,
  });

  const mcpServers = options.mcpServers ?? loadMcpServers(dataDir);
  const shouldStartMcp = options.enableMcp === true || mcpServers.length > 0;
  const mcp = shouldStartMcp
    ? await ensureMcpProviders({
        client,
        dataDir,
        servers: mcpServers,
        trustStore: options.mcpTrustStore,
        descriptorCache: options.mcpDescriptorCache,
        secretResolver: options.mcpSecretResolver,
        fetchImpl: options.fetchImpl,
      })
    : null;

  const registrations: HarnessCommandRegistration[] = [];
  if (options.registerDefaultHarness !== false) {
    registrations.push(
      resolveCodingAgentHarness({
        name: DEFAULT_CODING_HARNESS_NAME,
        idleMs: options.harnessIdleMs,
      }),
    );
  }
  if (options.harnesses) {
    registrations.push(...options.harnesses);
  }

  for (const registration of registrations) {
    await client.harnesses.register(registration.name, registration.spec);
  }

  const registeredHarnesses = registrations.map((r) => r.name);
  const codingHarnessName =
    registeredHarnesses.includes(DEFAULT_CODING_HARNESS_NAME)
      ? DEFAULT_CODING_HARNESS_NAME
      : (registeredHarnesses[0] ?? DEFAULT_CODING_HARNESS_NAME);

  return {
    dataDir,
    socketPath: daemon.socketPath,
    client,
    sessions: new DuyaSessionClient(client),
    profiles,
    codingHarnessName,
    registeredHarnesses,
    mcp,
    async dispose(): Promise<void> {
      try {
        if (mcp) {
          await mcp.stop();
        }
        if (options.ephemeral) {
          await providers.stop();
        }
      } finally {
        client.close();
        if (options.ephemeral) {
          await daemon.stop();
        }
      }
    },
  };
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProfileConfig } from "@duya/ai";
import { connectClient, type KernelClient } from "@duya/client-sdk";
import { DuyaSessionClient } from "../core/session.js";
import { defaultDataDir, loadModelProfiles } from "./config.js";
import { ensureKernelDaemon } from "./daemon.js";
import { ensureModelProviders } from "./providers.js";

export interface EnsureLocalHostOptions {
  dataDir?: string;
  socketPath?: string;
  wsListen?: string;
  sandbox?: "enforce" | "best-effort" | "disabled";
  durability?: "full" | "normal";
  profiles?: ModelProfileConfig[];
  harnessIdleMs?: number;
  /** Isolated test mode: tears down spawned daemon & providers on `dispose()`. */
  ephemeral?: boolean;
  fetchImpl?: typeof fetch;
}

export interface LocalHostHandle {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly client: KernelClient;
  readonly sessions: DuyaSessionClient;
  readonly profiles: ModelProfileConfig[];
  readonly codingHarnessName: string;
  dispose(): Promise<void>;
}

export function resolveCodingHarnessBin(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../harness/dist/bin/duya-harness.js"),
    path.resolve(here, "../../../../packages/harness/dist/bin/duya-harness.js"),
    path.resolve(process.cwd(), "packages/harness/dist/bin/duya-harness.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not locate built duya-harness.js; checked: ${candidates.join(", ")}`,
  );
}

/**
 * Ensures the local `duya-kerneld` daemon, shared `@duya/ai/provider`, and
 * `duya-coding` harness template are running and registered (R6).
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
    ephemeral: options.ephemeral,
    fetchImpl: options.fetchImpl,
  });

  const codingHarnessName = "duya-coding";
  const harnessBin = resolveCodingHarnessBin();
  const harnessArgs = [harnessBin, "--agent", "coding"];
  if (options.harnessIdleMs !== undefined) {
    harnessArgs.push("--idle-ms", String(options.harnessIdleMs));
  }

  await client.harnesses.register(codingHarnessName, {
    type: "command",
    program: process.execPath,
    args: harnessArgs,
    cwd: null,
    env: {},
  });

  return {
    dataDir,
    socketPath: daemon.socketPath,
    client,
    sessions: new DuyaSessionClient(client),
    profiles,
    codingHarnessName,
    async dispose(): Promise<void> {
      try {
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

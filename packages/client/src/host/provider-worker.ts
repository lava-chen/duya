import { attachmentResolver } from "./attachment-store.js";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { createPromptCacheDiagnostics, startModelProviderServer, startPrivateModelProviderWorker } from "@duya/ai/provider";
import { resolvePersistedModelProfile, type RegisteredModelProfile } from "./config.js";
import { createHostModelRuntime } from "./providers.js";

interface WorkerConfig {
  dataDir?: string;
  socketPath: string;
  prefix: string;
  profiles: RegisteredModelProfile[];
  workerMtimeMs?: number;
  preserveExistingSocket?: boolean;
}

async function main(): Promise<void> {
  if (process.argv.slice(2).includes("--kernel-private-stdio")) {
    if (process.argv.length !== 3 || process.argv[2] !== "--kernel-private-stdio" || process.stdin.isTTY) {
      throw new Error("Invalid private model worker invocation");
    }
    // In this mode the native verified owner supplies a one-profile snapshot
    // over inherited anonymous stdin. Never touch ordinary config env, data
    // directories, accounts, attachment files, or socket startup paths.
    await startPrivateModelProviderWorker(Duplex.from({ readable: process.stdin, writable: process.stdout }));
    return;
  }
  const raw = process.env.DUYA_PROVIDER_CONFIG_JSON;
  if (!raw) {
    throw new Error("Missing DUYA_PROVIDER_CONFIG_JSON");
  }
  let dispatcher: { close(): Promise<void> } | undefined;
  try {
    const mod = await import("undici") as {
      Agent?: new (opts: { keepAliveTimeout: number; keepAliveMaxTimeout: number; connections: number }) => { close(): Promise<void> };
      setGlobalDispatcher?: (agent: unknown) => void;
    };
    if (mod.Agent && mod.setGlobalDispatcher) {
      dispatcher = new mod.Agent({
        keepAliveTimeout: 60_000,
        keepAliveMaxTimeout: 300_000,
        connections: 32,
      });
      mod.setGlobalDispatcher(dispatcher);
    }
  } catch {
    // Fall back to Node's default fetch dispatcher when undici is unavailable.
  }

  const cfg = JSON.parse(raw) as WorkerConfig;
  const runtime = cfg.dataDir ? createHostModelRuntime(cfg.dataDir) : undefined;
  const diagnosticsPath = cfg.dataDir ? path.join(cfg.dataDir, "prompt-cache-diagnostics") : undefined;
  const handle = await startModelProviderServer({
    promptCacheDiagnostics: diagnosticsPath ? createPromptCacheDiagnostics(diagnosticsPath + ".jsonl",
      () => fs.existsSync(diagnosticsPath + ".enabled")) : undefined,
    socketPath: cfg.socketPath,
    preserveExistingSocket: cfg.preserveExistingSocket,
    prefix: cfg.prefix,
    profiles: cfg.profiles,
    runtime,
    resolveAttachment: cfg.dataDir ? attachmentResolver(cfg.dataDir) : undefined,
    resolveProfile: (id) =>
      (cfg.dataDir ? resolvePersistedModelProfile(cfg.dataDir, id) : undefined) ??
      cfg.profiles.find((p) => p.id === id),
  });

  const metaPath = cfg.dataDir ? path.join(cfg.dataDir, "model-provider.json") : null;
  if (metaPath && cfg.dataDir) {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ pid: process.pid, workerMtimeMs: cfg.workerMtimeMs ?? 0 }),
      "utf8",
    );
  }

  const shutdown = async () => {
    if (metaPath) {
      fs.rmSync(metaPath, { force: true });
    }
    await handle.close();
    await dispatcher?.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

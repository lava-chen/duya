import { attachmentResolver } from "./attachment-store.js";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { createModelProviderStreamHandler, createPromptCacheDiagnostics, startModelProviderServer } from "@duya/ai/provider";
import { resolvePersistedModelProfile, type RegisteredModelProfile } from "./config.js";
import { createHostModelRuntime } from "./providers.js";

interface WorkerConfig {
  dataDir?: string;
  socketPath: string;
  prefix: string;
  profiles: RegisteredModelProfile[];
  workerMtimeMs?: number;
}

async function main(): Promise<void> {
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

  let cfg: WorkerConfig;
  try {
    cfg = JSON.parse(raw) as WorkerConfig;
  } catch {
    throw new Error("Invalid model provider worker configuration");
  }
  const runtime = cfg.dataDir ? createHostModelRuntime(cfg.dataDir) : undefined;
  const diagnosticsPath = cfg.dataDir ? path.join(cfg.dataDir, "prompt-cache-diagnostics") : undefined;
  const options = {
    promptCacheDiagnostics: diagnosticsPath ? createPromptCacheDiagnostics(diagnosticsPath + ".jsonl",
      () => fs.existsSync(diagnosticsPath + ".enabled")) : undefined,
    socketPath: cfg.socketPath,
    prefix: cfg.prefix,
    profiles: cfg.profiles,
    runtime,
    resolveAttachment: cfg.dataDir ? attachmentResolver(cfg.dataDir) : undefined,
    resolveProfile: (id: string) =>
      (cfg.dataDir ? resolvePersistedModelProfile(cfg.dataDir, id) : undefined) ??
      cfg.profiles.find((p) => p.id === id),
  };
  if (process.argv[2] === "--kernel-private-stdio") {
    if (process.stdin.isTTY || process.stdout.isTTY) {
      throw new Error("Private model worker requires a parent-owned stdin/stdout channel");
    }
    const stream = Duplex.from({ readable: process.stdin, writable: process.stdout });
    createModelProviderStreamHandler(options, "private-stdio")(stream);
    // If the native bridge is force-killed, its private pipe handles close.
    // Do not keep an orphan Node worker alive on idle HTTP keepalive sockets.
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      const forced = setTimeout(() => process.exit(0), 1_000);
      void (dispatcher?.close() ?? Promise.resolve())
        .catch(() => {})
        .finally(() => { clearTimeout(forced); process.exit(0); });
    };
    stream.once("end", shutdown);
    stream.once("close", shutdown);
    return;
  }

  const handle = await startModelProviderServer(options);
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

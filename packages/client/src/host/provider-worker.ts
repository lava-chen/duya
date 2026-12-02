import { startModelProviderServer } from "@duya/ai/provider";
import type { ModelProfileConfig } from "@duya/ai";

interface WorkerConfig {
  socketPath: string;
  prefix: string;
  profiles: ModelProfileConfig[];
}

async function main(): Promise<void> {
  const raw = process.env.DUYA_PROVIDER_CONFIG_JSON;
  if (!raw) {
    throw new Error("Missing DUYA_PROVIDER_CONFIG_JSON");
  }
  const cfg = JSON.parse(raw) as WorkerConfig;
  const handle = await startModelProviderServer({
    socketPath: cfg.socketPath,
    prefix: cfg.prefix,
    profiles: cfg.profiles,
  });

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  process.stderr.write(
    `duya-provider-worker fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});

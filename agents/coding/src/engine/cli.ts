#!/usr/bin/env node
import { runCodingAgent } from "./index.js";

interface CliArgs {
  model?: string;
  idleMs?: number;
  enableMcpInstall: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    idleMs: process.env.DUYA_HARNESS_IDLE_MS !== undefined ? Number(process.env.DUYA_HARNESS_IDLE_MS) : undefined,
    enableMcpInstall: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--model") {
      args.model = argv[++i] ?? args.model;
    } else if (token === "--enable-mcp-install") {
      args.enableMcpInstall = true;
    } else if (token === "--idle-ms") {
      args.idleMs = Number(argv[++i] ?? args.idleMs);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  await runCodingAgent({
    ...(opts.model ? { modelProfile: opts.model } : {}),
    enableMcpInstall: opts.enableMcpInstall,
    ...(opts.idleMs !== undefined && Number.isFinite(opts.idleMs) ? { idleParkMs: opts.idleMs } : {}),
  });
}

main().catch((err) => {
  process.stderr.write(
    `duya-agent-coding fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

#!/usr/bin/env node
import { runCodingAgent } from "../agents/coding/index.js";

interface CliArgs {
  agent: string;
  model: string;
  idleMs: number;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    agent: process.env.DUYA_HARNESS_AGENT ?? "coding",
    model: process.env.DUYA_MODEL_PROFILE ?? "default",
    idleMs: Number(process.env.DUYA_HARNESS_IDLE_MS ?? 30_000),
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--agent" || token === "--preset") {
      args.agent = argv[++i] ?? args.agent;
    } else if (token === "--model") {
      args.model = argv[++i] ?? args.model;
    } else if (token === "--idle-ms") {
      args.idleMs = Number(argv[++i] ?? args.idleMs);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.agent !== "coding") {
    throw new Error(`Unsupported harness agent: ${opts.agent}`);
  }

  await runCodingAgent({
    modelProfile: opts.model,
    idleParkMs: opts.idleMs,
  });
}

main().catch((err) => {
  process.stderr.write(
    `duya-harness fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

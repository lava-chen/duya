#!/usr/bin/env node
import { runCodingAgent } from "./index.js";

interface CliArgs {
  model: string;
  idleMs: number;
  enableMcpInstall: boolean;
  delegateHarnesses: string[];
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    model: process.env.DUYA_MODEL_PROFILE ?? "default",
    idleMs: Number(process.env.DUYA_HARNESS_IDLE_MS ?? 30_000),
    enableMcpInstall: false,
    delegateHarnesses: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--model") {
      args.model = argv[++i] ?? args.model;
    } else if (token === "--enable-mcp-install") {
      args.enableMcpInstall = true;
    } else if (token === "--idle-ms") {
      args.idleMs = Number(argv[++i] ?? args.idleMs);
    } else if (token === "--delegate-harness") {
      const name = argv[++i];
      if (name && !name.startsWith("-")) args.delegateHarnesses.push(name);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  await runCodingAgent({
    modelProfile: opts.model,
    enableMcpInstall: opts.enableMcpInstall,
    idleParkMs: opts.idleMs,
    ...(opts.delegateHarnesses.length > 0
      ? { subagentOptions: { additionalHarnessTemplates: opts.delegateHarnesses } }
      : {}),
  });
}

main().catch((err) => {
  process.stderr.write(
    `duya-agent-coding fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

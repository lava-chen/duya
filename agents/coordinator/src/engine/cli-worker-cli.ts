#!/usr/bin/env node
import { runCliWorker } from "./cli-worker-loop.js";

runCliWorker().catch((err) => {
  process.stderr.write(
    `[duya-cli-worker] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exitCode = 1;
});

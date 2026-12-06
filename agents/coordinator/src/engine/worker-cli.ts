#!/usr/bin/env node
import { runCoordinatorWorker } from "./worker-loop.js";

runCoordinatorWorker().catch((err) => {
  process.stderr.write(
    `[duya-coordinator-worker] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exitCode = 1;
});

#!/usr/bin/env node
import { runCoordinator } from "./native-coordinator.js";

runCoordinator().catch((err) => {
  process.stderr.write(
    `[duya-coordinator] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exitCode = 1;
});

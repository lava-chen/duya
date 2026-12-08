#!/usr/bin/env node

// The historical workflow is an explicit demo/legacy entry mode, not a fallback.
const workflow = ["scripted", "llm"].includes(process.env.DUYA_COORDINATOR_POLICY ?? "");
const execute = workflow
  ? import("./coordinator-loop.js").then(({ runCoordinator }) => runCoordinator())
  : import("./native-coordinator.js").then(({ runNativeCoordinator }) => runNativeCoordinator());

execute.catch((err) => {
  process.stderr.write(
    `[duya-coordinator] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exitCode = 1;
});

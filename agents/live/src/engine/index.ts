import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runLiveHarnessCli } from "./actor.js";

export * from "./actor.js";
export * from "./continuous.js";
export * from "./state.js";
export * from "./safety.js";
export * from "./planner/index.js";
export * from "./router/index.js";
export * from "./motor/index.js";
export * from "./realtime/index.js";
export * from "./audio/index.js";
export * from "./decider/index.js";
export * from "./data-channel-client.js";
export * from "./telemetry.js";

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runLiveHarnessCli().catch((err) => {
    process.stderr.write(`duya-agent-live fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

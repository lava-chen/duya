import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const entries = [
  ["src/engine/coordinator-cli.ts", "dist/engine/coordinator-cli.cjs"],
  ["src/engine/worker-cli.ts", "dist/engine/worker-cli.cjs"],
  ["src/engine/cli-worker-cli.ts", "dist/engine/cli-worker-cli.cjs"],
];

await Promise.all(
  entries.map(([src, out]) =>
    build({
      entryPoints: [fileURLToPath(new URL(src, root))],
      outfile: fileURLToPath(new URL(out, root)),
      bundle: true,
      platform: "node",
      target: "node22",
      format: "cjs",
      minify: true,
      logOverride: {
        // @duya/agent-coding barrel re-exports registration.js (which references import.meta.url);
        // coordinator never calls resolveCodingAgentBin() at runtime.
        "empty-import-meta": "silent",
      },
      logLevel: "warning",
    }),
  ),
);

// Emit an independent Node entrypoint that does not depend on Electron's ASAR.
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePublicSources } from "../../../scripts/workspace-public-sources.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export async function buildPosixProviderWorker(outfile) {
  await build({
    absWorkingDir: root,
    entryPoints: ["packages/client/src/host/provider-worker.ts"],
    outfile: path.resolve(outfile),
    platform: "node",
    format: "cjs",
    target: "node22",
    bundle: true,
    define: { "import.meta.url": "__duyaBundleModuleUrl" },
    banner: { js: 'const __duyaBundleModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
    plugins: [workspacePublicSources(root)],
    logOverride: { "empty-import-meta": "error" },
  });
}

// Standalone Node worker, intentionally emitted outside Electron's app.asar.
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePublicSources } from "../../../scripts/workspace-public-sources.mjs";
import { WINDOWS_DESKTOP_WORKER } from "../../../scripts/windows-provider-package.mjs";

const APP_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = path.resolve(APP_ROOT, "../..");

export async function buildStandaloneProviderWorker(outputPath) {
  await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: ["packages/client/src/host/provider-worker.ts"],
    outfile: path.resolve(outputPath),
    platform: "node",
    format: "cjs",
    target: "node22",
    bundle: true,
    define: { "import.meta.url": "__duyaBundleModuleUrl" },
    banner: { js: 'const __duyaBundleModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
    plugins: [workspacePublicSources(REPO_ROOT)],
    logOverride: { "empty-import-meta": "error" },
  });
}

export function buildWindowsProviderWorker(outputDirectory) {
  return buildStandaloneProviderWorker(path.join(outputDirectory, WINDOWS_DESKTOP_WORKER));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWindowsProviderWorker(process.argv[2] ?? path.join(APP_ROOT, "dist-electron", "bin"));
}

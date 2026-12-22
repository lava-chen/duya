import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { buildStandaloneProviderWorker, buildWindowsProviderWorker } from "./build-windows-provider-worker.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePublicSources } from "../../../scripts/workspace-public-sources.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const outdir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(appRoot, "dist-electron");

const config = {
  absWorkingDir: appRoot,
  outdir,
  outExtension: { ".js": ".cjs" },
  platform: "node",
  format: "cjs",
  target: "node22",
  logOverride: { "empty-import-meta": "error" },
  sourcemap: true,
  bundle: true,
  external: ["electron"],
  plugins: [workspacePublicSources(path.resolve(appRoot, "../.."))],
  logLevel: "info",
};
await build({
  ...config,
  entryPoints: { main: "src/main/index.ts" },
  // The main CJS bundle preserves package-relative URL behavior.
  define: { "import.meta.url": "__duyaBundleModuleUrl" },
  banner: { js: 'const __duyaBundleModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
});
// Sandbox preloads cannot import node:url. Keep Node shims out of this entry.
await build({ ...config, entryPoints: { preload: "src/preload/index.ts" } });
if (process.platform === "win32") {
  await buildWindowsProviderWorker(path.join(outdir, "bin"));
} else {
  await buildStandaloneProviderWorker(path.join(outdir, "posix-provider", "provider-worker.cjs"));
}

await copyFile(path.resolve(appRoot, "../../agents/coding/dist/engine/isolated.bundle.gz"), path.join(outdir, "coding-isolated.gz"));
await copyFile(path.resolve(appRoot, "../../agents/dreaming/dist/reflect-worker.bundle.mjs"), path.join(outdir, "reflect-worker.mjs"));

const liveDir = path.join(outdir, "live");
await mkdir(liveDir, { recursive: true });
for (const asset of ["preload.cjs", "index.html", "renderer.js", "pcm-worklet.js", "style.css", "sample.html", "sample.js", "sample-preload.cjs"]) {
  await copyFile(path.join(appRoot, "live", asset), path.join(liveDir, asset));
}

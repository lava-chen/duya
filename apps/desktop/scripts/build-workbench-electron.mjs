import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { buildPosixProviderWorker } from "./build-posix-provider-worker.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePublicSources } from "../../../scripts/workspace-public-sources.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const outdir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(appRoot, "dist-electron");

const scopedWindows = process.env.DUYA_BUILD_WINDOWS_SCOPED_OWNER === "1";
if (scopedWindows && (process.platform !== "win32" || !/^[a-f0-9]{64}$/.test(process.env.DUYA_WINDOWS_PUBLISHER_SHA256 ?? ""))) {
  throw new Error("Windows scoped workbench requires an explicit approved publisher build pin");
}
const windowsBuildDefines = {
  "__DUYA_INSTALLED_LPAC_FIXTURE__": JSON.stringify(process.env.DUYA_BUILD_INSTALLED_LPAC_FIXTURE === "1"),
  "__DUYA_WINDOWS_SCOPED_OWNER__": JSON.stringify(scopedWindows),
};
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
  define: { "import.meta.url": "__duyaBundleModuleUrl", ...windowsBuildDefines },
  banner: { js: 'const __duyaBundleModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
});
// Sandbox preloads cannot import node:url. Keep Node shims out of this entry.
await build({ ...config, entryPoints: { preload: "src/preload/index.ts" }, define: windowsBuildDefines });

if (process.platform === "darwin" || process.platform === "linux") {
  await buildPosixProviderWorker(path.join(outdir, "posix-provider", "provider-worker.cjs"));
}

await copyFile(path.resolve(appRoot, "../../agents/coding/dist/engine/isolated.bundle.gz"), path.join(outdir, "coding-isolated.gz"));
await copyFile(path.resolve(appRoot, "../../agents/dreaming/dist/reflect-worker.bundle.mjs"), path.join(outdir, "reflect-worker.mjs"));

const liveDir = path.join(outdir, "live");
await mkdir(liveDir, { recursive: true });
for (const asset of ["preload.cjs", "index.html", "renderer.js", "pcm-worklet.js", "style.css", "sample.html", "sample.js", "sample-preload.cjs"]) {
  await copyFile(path.join(appRoot, "live", asset), path.join(liveDir, asset));
}

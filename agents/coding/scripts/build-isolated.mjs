import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const require = createRequire(new URL("package.json", root));
const requireQuickJs = createRequire(require.resolve("quickjs-emscripten"));
const wasm = await readFile(requireQuickJs.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"));
const common = { bundle: true, platform: "node", target: "node22", format: "cjs",
  minify: true, write: false, logLevel: "silent" };
const worker = await build({
  ...common,
  entryPoints: [fileURLToPath(new URL("src/engine/extensions/code-mode/sandbox-worker.mjs", root))],
  define: {
    __DUYA_CODE_MODE_WASM_BASE64__: JSON.stringify(wasm.toString("base64")),
    // Emscripten's ESM glue uses createRequire(import.meta.url). This Worker
    // has no on-disk filename; WASM bytes are supplied directly above.
    "import.meta.url": JSON.stringify("file:///duya-code-mode-worker.cjs"),
  },
});
const result = await build({
  ...common,
  entryPoints: [fileURLToPath(new URL("src/engine/cli.ts", root))],
  define: { __DUYA_EMBEDDED_CODE_MODE_WORKER__: JSON.stringify(worker.outputFiles[0].text) },
});
const gzip = gzipSync(result.outputFiles[0].contents, { level: 9 });
// Mirrors isolatedCodingSpec's portable exec argument budget; do not emit an unusable artifact.
if (gzip.toString("base64").length > 1_000_000) throw new Error("Isolated Coding bundle exceeds the argument allowance");
await writeFile(new URL("dist/engine/isolated.bundle.gz", root), gzip);

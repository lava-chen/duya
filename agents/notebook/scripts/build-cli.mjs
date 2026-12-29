import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("src/engine/notebook-cli.ts", root))],
  outfile: fileURLToPath(new URL("dist/engine/notebook-cli.cjs", root)),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  define: {
    // Preserve notebook-cli's isEntrypoint guard under CommonJS bundling.
    "import.meta.url": "__duyaImportMetaUrl",
  },
  banner: {
    js: 'const __duyaImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
  },
  logLevel: "warning",
});

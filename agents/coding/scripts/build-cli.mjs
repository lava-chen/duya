import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("src/engine/cli.ts", root))],
  outfile: fileURLToPath(new URL("dist/engine/cli.cjs", root)),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  define: {
    __DUYA_CLI_BUNDLED__: "true",
    __DUYA_EMBEDDED_CODE_MODE_WORKER__: "undefined",
  },
  logOverride: {
    // Unbundled ESM fallbacks reference import.meta.url behind __DUYA_CLI_BUNDLED__ guards.
    "empty-import-meta": "silent",
  },
  logLevel: "warning",
});

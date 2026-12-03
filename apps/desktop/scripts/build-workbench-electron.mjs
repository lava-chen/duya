import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePublicSources } from "../../../scripts/workspace-public-sources.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const outdir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(appRoot, "dist-electron");

await build({
  absWorkingDir: appRoot,
  entryPoints: {
    main: "src/main/index.ts",
    preload: "src/preload/index.ts",
  },
  outdir,
  outExtension: { ".js": ".cjs" },
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: true,
  bundle: true,
  external: ["electron"],
  plugins: [workspacePublicSources(path.resolve(appRoot, "../.."))],
  logLevel: "info",
});

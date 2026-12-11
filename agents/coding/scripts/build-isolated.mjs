import { writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const result = await build({ entryPoints: [fileURLToPath(new URL("src/engine/cli.ts", root))],
  bundle: true, platform: "node", target: "node22", format: "cjs", minify: true, write: false, logLevel: "silent" });
await writeFile(new URL("dist/engine/isolated.bundle.gz", root), gzipSync(result.outputFiles[0].contents, { level: 9 }));

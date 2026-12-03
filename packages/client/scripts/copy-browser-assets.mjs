import { copyFile, glob, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const source = new URL("../src/browser-host/", import.meta.url);
const output = new URL("../dist/browser-host/", import.meta.url);

for await (const path of glob("**/*.css", { cwd: fileURLToPath(source) })) {
  const destination = new URL(path, output);
  await mkdir(dirname(fileURLToPath(destination)), { recursive: true });
  await copyFile(new URL(path, source), destination);
}

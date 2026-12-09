import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const source = new URL("../src/browser-host/", import.meta.url);
const output = new URL("../dist/browser-host/", import.meta.url);

for await (const path of glob(["**/*.css", "assets/provider-logos/*.svg", "assets/provider-logos/NOTICE.txt", "assets/marketplace-logos/*.svg"], { cwd: fileURLToPath(source) })) {
  const destination = new URL(path, output);
  await mkdir(dirname(fileURLToPath(destination)), { recursive: true });
  // Read + write instead of copyFile: copyFile goes through copy_file_range, which
  // returns EPERM on some btrfs mounts and fails the whole build.
  await writeFile(destination, await readFile(new URL(path, source)));
}

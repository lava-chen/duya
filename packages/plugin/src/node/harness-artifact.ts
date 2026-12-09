import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePluginManifest } from "../manifest.js";

export function localHarnessDirectoryName(id: string): string {
  return `local-harness-${createHash("sha256").update(id).digest("hex")}`;
}

/** Hash the complete unpacked artifact in a stable order before authorizing its code. */
export function inspectLocalHarnessArtifact(directory: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  let entries = 0;
  let manifestBytes: Buffer | undefined;
  function walk(root: string, parts: string[]) {
    for (const name of readdirSync(root).sort()) {
      const path = join(root, name);
      const relative = [...parts, name];
      const stat = lstatSync(path);
      if (++entries > 4096 || relative.length > 32) throw new Error("Harness artifact has too many entries.");
      if (stat.isDirectory()) {
        walk(path, relative);
        continue;
      }
      if (!stat.isFile()) throw new Error("Harness artifacts accept only regular files and directories.");
      bytes += stat.size;
      if (bytes > 128 * 1024 * 1024) throw new Error("Harness artifact exceeds 128 MiB.");
      const content = readFileSync(path);
      if (content.length !== stat.size) throw new Error("Harness artifact changed while reading.");
      if (relative.length === 1 && name === "duya-plugin.json") manifestBytes = content;
      hash.update(JSON.stringify(relative)).update("\0").update(createHash("sha256").update(content).digest());
    }
  }
  if (!lstatSync(directory).isDirectory()) throw new Error("Select an unpacked Harness artifact directory.");
  walk(directory, []);
  if (!manifestBytes) throw new Error("Harness artifact does not contain duya-plugin.json.");
  const manifest = parsePluginManifest(JSON.parse(manifestBytes.toString("utf8")));
  if (!manifest.agent) throw new Error("Harness artifact does not declare an Agent.");
  const integrity = `sha256-${hash.digest("hex")}`;
  return { manifest, integrity, approval: `${manifest.id}@${integrity}` };
}

import { createHash } from "node:crypto";
import { fstatSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appDirectoryEntries, readBoundedAppFd, withAppChild, withAppDirectory } from "./app-no-follow.js";
import { parsePluginManifest } from "../manifest.js";

export function localHarnessDirectoryName(id: string): string {
  return `local-harness-${createHash("sha256").update(id).digest("hex")}`;
}

/** Hash the complete unpacked artifact in a stable order before authorizing its code. */
export function inspectLocalHarnessArtifact(directory: string, capture?: {
  relativePath: string;
  maxBytes: number;
  maxEntries: number;
  maxCaptureBytes: number;
}) {
  const hash = createHash("sha256");
  let bytes = 0;
  let entries = 0;
  let manifestBytes: Buffer | undefined;
  let capturedBytes: Buffer | undefined;
  function walk(root: string, parts: string[]) {
    for (const name of readdirSync(root).sort()) {
      const path = join(root, name);
      const relative = [...parts, name];
      const stat = lstatSync(path);
      if (++entries > Math.min(4096, capture?.maxEntries ?? 4096) || relative.length > 32) throw new Error("Harness artifact has too many entries.");
      if (stat.isDirectory()) {
        walk(path, relative);
        continue;
      }
      if (!stat.isFile()) throw new Error("Harness artifacts accept only regular files and directories.");
      bytes += stat.size;
      if (bytes > Math.min(128 * 1024 * 1024, capture?.maxBytes ?? Infinity)) throw new Error("Harness artifact exceeds 128 MiB.");
      const shouldCapture = capture?.relativePath === relative.join("/");
      if (shouldCapture && stat.size > capture!.maxCaptureBytes) throw new Error("App HTML exceeds its inspection bound.");
      const content = readFileSync(path);
      if (content.length !== stat.size) throw new Error("Harness artifact changed while reading.");
      if (relative.length === 1 && name === "duya-plugin.json") manifestBytes = content;
      if (shouldCapture) capturedBytes = content;
      hash.update(JSON.stringify(relative)).update("\0").update(createHash("sha256").update(content).digest());
    }
  }
  function walkRetained(fd: number, parts: string[], limits: NonNullable<typeof capture>) {
    const before = fstatSync(fd, { bigint: true });
    if (parts.length > 32) throw new Error("App artifact is nested too deeply.");
    for (const name of appDirectoryEntries(fd, limits.maxEntries - entries)) {
      if (++entries > limits.maxEntries) throw new Error("App artifact exceeds its entry bound.");
      const relative = [...parts, name];
      withAppChild(fd, name, child => {
        const file = fstatSync(child);
        if (file.isDirectory()) return walkRetained(child, relative, limits);
        const shouldCapture = limits.relativePath === relative.join("/");
        const limit = Math.min(limits.maxBytes - bytes, shouldCapture ? limits.maxCaptureBytes : Infinity);
        const content = readBoundedAppFd(child, limit);
        bytes += content.length;
        if (relative.length === 1 && name === "duya-plugin.json") manifestBytes = content;
        if (shouldCapture) capturedBytes = content;
        hash.update(JSON.stringify(relative)).update("\0").update(createHash("sha256").update(content).digest());
      });
    }
    const after = fstatSync(fd, { bigint: true });
    if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("App directory changed during inspection.");
    }
  }
  if (capture) withAppDirectory(directory, fd => walkRetained(fd, [], capture));
  else {
  if (!lstatSync(directory).isDirectory()) throw new Error("Select an unpacked Harness artifact directory.");
    walk(directory, []);
  }
  if (!manifestBytes) throw new Error("Harness artifact does not contain duya-plugin.json.");
  const manifest = parsePluginManifest(JSON.parse(manifestBytes.toString("utf8")));
  if (!manifest.agent) throw new Error("Harness artifact does not declare an Agent.");
  const integrity = `sha256-${hash.digest("hex")}`;
  return { manifest, integrity, approval: `${manifest.id}@${integrity}`, capturedBytes };
}

/** Bounded, no-follow preference read for the opted-in App admission path only. */
export function readInstalledAppPreferences(dataDir: string): unknown {
  return withAppDirectory(dataDir, fd => withAppChild(fd, "plugins.json",
    child => JSON.parse(readBoundedAppFd(child, 128 * 1024).toString("utf8"))));
}

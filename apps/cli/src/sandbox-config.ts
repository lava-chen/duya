import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSandboxConfig } from "@duya/client";

export function loadSandboxConfig(file: string, remote = false) {
  return parseSandboxConfig(JSON.parse(readFileSync(file, "utf8")), (root) => {
    if (remote && !root.startsWith("/")) throw new Error("Remote isolation roots must be absolute target paths");
    return path.resolve(path.dirname(file), root);
  });
}

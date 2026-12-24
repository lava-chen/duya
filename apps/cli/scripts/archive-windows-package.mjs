import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

const [input, output] = process.argv.slice(2);
if (!input || !output || !output.endsWith(".tar.gz")) {
  throw new Error("Usage: node archive-windows-package.mjs <duya-cli directory> <archive.tar.gz>");
}
const source = path.resolve(input);
const destination = path.resolve(output);
if (path.basename(source) !== "duya-cli" || !lstatSync(source).isDirectory()) {
  throw new Error("Expected the packaged duya-cli directory");
}
const temp = mkdtempSync(path.join(path.dirname(destination), ".duya-archive-"));
try {
  // tar only receives a relative archive filename; Windows drive letters must
  // not reach the argument interpreted as a possible remote archive.
  const archive = spawnSync(process.platform === "win32" ? "tar.exe" : "tar",
    ["-czf", "./package.tar.gz", "-C", path.dirname(source), "duya-cli"],
    { cwd: temp, stdio: "inherit" });
  if (archive.error || archive.status !== 0) {
    throw new Error("Failed to archive the CLI package", { cause: archive.error });
  }
  renameSync(path.join(temp, "package.tar.gz"), destination);
} finally {
  rmSync(temp, { recursive: true, force: true });
}

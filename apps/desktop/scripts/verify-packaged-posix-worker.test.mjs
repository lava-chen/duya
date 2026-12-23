import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
const script = fileURLToPath(new URL("./verify-packaged-posix-worker.mjs", import.meta.url));

test("requires identical ordinary POSIX worker bytes in packaged Resources", t => {
  const root = mkdtempSync(join(tmpdir(), "duya-posix-worker-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const resources = join(root, "resources");
  const sourceDir = join(project, "dist-electron", "posix-provider");
  const packedDir = join(resources, "bin");
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(packedDir, { recursive: true });
  const source = join(sourceDir, "provider-worker.cjs");
  const packed = join(packedDir, "provider-worker.cjs");
  const run = () => spawnSync(process.execPath, [script, resources, project], { encoding: "utf8" });
  writeFileSync(source, "module.exports = 1;\n");
  assert.notEqual(run().status, 0);
  writeFileSync(packed, "module.exports = 2;\n");
  assert.match(run().stderr, /differs from staging/);
  writeFileSync(packed, "module.exports = 1;\n");
  assert.equal(run().status, 0);
  if (process.platform !== "win32") {
    rmSync(packed);
    symlinkSync(source, packed);
    assert.match(run().stderr, /ordinary POSIX provider worker file/);
  }
});

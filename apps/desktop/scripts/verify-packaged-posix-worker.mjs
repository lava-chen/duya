import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import { join } from "node:path";

const [resources, projectRoot] = process.argv.slice(2);
assert(resources && projectRoot, "Expected packaged Resources and Desktop project paths");
async function digest(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size <= 0) throw new Error("Expected a nonempty ordinary POSIX provider worker file");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  assert.equal(bytes, info.size, "POSIX provider worker size changed while reading");
  return { bytes, sha256: hash.digest("hex") };
}
const staged = await digest(join(projectRoot, "dist-electron", "posix-provider", "provider-worker.cjs"));
const packed = await digest(join(resources, "bin", "provider-worker.cjs"));
assert.deepEqual(packed, staged, "Packaged POSIX provider worker differs from staging");
console.log("Packaged POSIX provider worker matches staging:", staged.sha256);

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { acquireMcpExecutionLease, protectedMcpBlocker } from "./mcp-execution-lease.js";

const run = (dataDir: string, mode: "protected" | "stdio", crash = false) =>
  spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { acquireMcpExecutionLease } from ${JSON.stringify(new URL("../../dist/host/mcp-execution-lease.js", import.meta.url).href)};
    const release = acquireMcpExecutionLease(process.argv[1], process.argv[2]);
    if (process.argv[3] === "crash") process.kill(process.pid, "SIGKILL");
    release();
  `, dataDir, mode, ...(crash ? ["crash"] : [])], { encoding: "utf8" });

test("protected clients in separate processes exclude stdio until the last lease closes", () => {
  const dir = mkdtempSync(join(tmpdir(), "duya-mcp-execution-"));
  try {
    const first = acquireMcpExecutionLease(dir, "protected");
    const second = acquireMcpExecutionLease(dir, "protected");
    try {
      expect(run(dir, "protected").status).toBe(0);
      expect(run(dir, "stdio").stderr).toContain("cannot run concurrently");
      first();
      expect(run(dir, "stdio").stderr).toContain("cannot run concurrently");
    } finally { first(); second(); }
    expect(run(dir, "stdio").status).toBe(0);
    expect(run(dir, "protected").status).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("advisory checks do not keep a lease or change the admission rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "duya-mcp-execution-"));
  try {
    expect(protectedMcpBlocker(dir)).toBeNull();
    const release = acquireMcpExecutionLease(dir, "stdio");
    try { expect(protectedMcpBlocker(dir)).toBe("stdio-conflict"); }
    finally { release(); }
    expect(protectedMcpBlocker(dir)).toBeNull();
    expect(run(dir, "stdio").status).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a crashed stdio owner does not authorize protected clients", () => {
  const dir = mkdtempSync(join(tmpdir(), "duya-mcp-execution-"));
  try {
    expect(run(dir, "stdio", true).signal).toBe("SIGKILL");
    expect(protectedMcpBlocker(dir)).toBe("stdio-unclean");
    expect(run(dir, "protected").stderr).toContain("did not shut down cleanly");
    expect(run(dir, "stdio").status).toBe(0);
    expect(run(dir, "protected").stderr).toContain("did not shut down cleanly");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

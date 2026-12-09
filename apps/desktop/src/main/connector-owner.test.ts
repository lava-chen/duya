import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireConnectorOwner } from "./connector-owner.js";

it("excludes a second process even through a data-dir alias; crash releases ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duya-connector-owner-"));
  const root = join(dir, "data");
  const alias = join(dir, "second-profile-root");
  const script = `
    import { acquireConnectorOwner } from ${JSON.stringify(new URL("./connector-owner.ts", import.meta.url).href)};
    const release = acquireConnectorOwner(process.argv[1]);
    process.once("exit", release);
    process.stdout.write("ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, root], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  try {
    const ready = await Promise.race([once(child.stdout, "data").then(([data]) => String(data)), exited.then(() => "exited")]);
    expect(ready).toBe("ready");
    symlinkSync(root, alias, "junction");
    expect(() => acquireConnectorOwner(alias)).toThrow("Another Duya process owns");
    child.kill("SIGKILL");
    await exited;
    acquireConnectorOwner(alias)();
    acquireConnectorOwner(root)();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

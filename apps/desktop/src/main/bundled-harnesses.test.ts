import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLocalHarnessArtifact } from "@duya/plugin/node";
import codingManifest from "@duya/agent-coding/duya-plugin.json";
import { packagedHarnessBootstrap, packagedHarnessRegistrations } from "./bundled-harnesses";
import type { KernelEndpoint } from "../shared/ipc-contract";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const owned: KernelEndpoint = { mode: "embedded", localConnectorHost: true, wsUrl: "ws://127.0.0.1:1234", token: "fixture" };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "packaged-harness-test-"));
  roots.push(root);
  const resources = join(root, "resources"), data = join(root, "data");
  const bundles = join(resources, "bundled-plugins"), artifact = join(bundles, "fixture");
  mkdirSync(artifact, { recursive: true });
  mkdirSync(data);
  writeFileSync(join(artifact, "harness.mjs"), "export {};");
  const manifest = {
    ...codingManifest, id: "fixture:sample",
    agent: { ...codingManifest.agent, harnessName: "fixture-harness", client: undefined,
      entrypoint: { program: "node", args: ["./harness.mjs"] } },
    contributes: undefined,
  };
  writeFileSync(join(artifact, "duya-plugin.json"), JSON.stringify(manifest));
  const { integrity } = inspectLocalHarnessArtifact(artifact);
  const entry = { directory: "fixture", id: manifest.id, version: manifest.version, integrity,
    protocol: manifest.agent.protocol.id, harnessName: manifest.agent.harnessName };
  const index = join(bundles, "index.json");
  writeFileSync(index, JSON.stringify([entry]));
  return { artifact, resources, data, entry, index };
}

describe("packaged Harness registration", () => {
  it("reads the generic package-owned index and honors disabled plug-ins", () => {
    const { artifact, resources, data, entry } = fixture();
    const rows = packagedHarnessRegistrations(resources, data, "/exact/default-runtime");
    expect(rows[0]).toMatchObject({
      pluginId: entry.id, name: entry.harnessName,
      spec: { program: "/exact/default-runtime", args: [join(artifact, "harness.mjs")], env: { ELECTRON_RUN_AS_NODE: "1" } },
    });
    writeFileSync(join(data, "plugins.json"), JSON.stringify({ disabled: [entry.id] }));
    expect(packagedHarnessRegistrations(resources, data, "/exact/default-runtime")).toEqual([]);
  });

  it("does not register when local plug-in preferences are unreadable", () => {
    const { resources, data } = fixture();
    writeFileSync(join(data, "plugins.json"), "{");
    expect(() => packagedHarnessRegistrations(resources, data, "node")).toThrow(/preferences/);
  });

  it("rejects changed bytes, escaped directories and symlink entries", () => {
    const { artifact, resources, data, entry, index } = fixture();
    writeFileSync(join(artifact, "harness.mjs"), "export const changed = true;");
    expect(() => packagedHarnessRegistrations(resources, data, "node")).toThrow(/does not match/);
    writeFileSync(index, JSON.stringify([{...entry, directory: "../fixture" }]));
    expect(() => packagedHarnessRegistrations(resources, data, "node")).toThrow(/directory entry/);
    symlinkSync(artifact, join(resources, "bundled-plugins", "escape"), "dir");
    writeFileSync(index, JSON.stringify([{...entry, directory: "escape" }]));
    expect(() => packagedHarnessRegistrations(resources, data, "node")).toThrow(/directory/);
  });

  it("never registers on external routes and registers once per owned endpoint, including recovery", async () => {
    const { resources, data } = fixture();
    const register = vi.fn(async () => {}), close = vi.fn();
    const connect = vi.fn(async () => ({ harnesses: { register }, close }));
    const bootstrap = packagedHarnessBootstrap({
      localSocketPath: () => "/verified.sock", localPluginDataDir: () => data,
    }, { packaged: true, resources, executable: "node", connect: connect as never });
    await bootstrap.prepare({ ...owned, mode: "external" });
    expect(connect).not.toHaveBeenCalled();
    await Promise.all([bootstrap.prepare(owned), bootstrap.prepare(owned)]);
    expect(register).toHaveBeenCalledTimes(1);
    await bootstrap.prepare({ ...owned, token: "new-owned-connection" });
    expect(register).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls).toEqual([["/verified.sock"], ["/verified.sock"]]);
  });
});

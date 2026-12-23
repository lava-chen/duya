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
const owned: KernelEndpoint = { mode: "embedded", localConnectorHost: true, wsUrl: "ws://127.0.0.1:1234", token: "a".repeat(64) };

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

  it("authenticates and registers once per owned endpoint, including recovery", async () => {
    const { resources, data } = fixture();
    const register = vi.fn(async () => ({ registered: true })), close = vi.fn();
    const connect = vi.fn(async () => ({ harnesses: { register }, close }));
    const bootstrap = packagedHarnessBootstrap({ localPluginDataDir: () => data },
      { packaged: true, resources, executable: "node", connect: connect as never });
    expect(await Promise.all([bootstrap.prepare(owned), bootstrap.prepare(owned)])).toEqual([true, true]);
    expect(register).toHaveBeenCalledTimes(1);
    const successor = { ...owned, token: "b".repeat(64) };
    expect(await bootstrap.prepare(successor)).toBe(true);
    expect(register).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls).toEqual([[owned.wsUrl, { token: owned.token }], [successor.wsUrl, { token: successor.token }]]);
  });

  it("never indicates readiness on an external, unauthorized, or development route", async () => {
    const { resources, data } = fixture();
    const connect = vi.fn();
    const make = (packaged: boolean) => packagedHarnessBootstrap({ localPluginDataDir: () => data },
      { packaged, resources, executable: "node", connect });
    const run = make(true);
    expect(await run.prepare({ ...owned, mode: "external" })).toBe(false);
    expect(await run.prepare({ ...owned, localConnectorHost: undefined })).toBe(false);
    expect(await run.prepare({ ...owned, wsUrl: "wss://remote.invalid:443" })).toBe(false);
    expect(await run.prepare({ ...owned, wsUrl: "ws://127.0.0.1:1234/other" })).toBe(false);
    expect(await run.prepare({ ...owned, token: "invalid" })).toBe(false);
    expect(await make(false).prepare(owned)).toBe(false);
    expect(connect).not.toHaveBeenCalled();
  });

  it("never claims readiness with missing or disabled artifacts, failed authentication, or rejected registration", async () => {
    const { resources, data, entry, index } = fixture();
    const register = vi.fn().mockResolvedValue({ registered: false }), close = vi.fn();
    const connect = vi.fn().mockResolvedValue({ harnesses: { register }, close });
    const bootstrap = packagedHarnessBootstrap({ localPluginDataDir: () => data },
      { packaged: true, resources, executable: "node", connect });
    const preferences = join(data, "plugins.json");
    writeFileSync(preferences, JSON.stringify({ disabled: [entry.id] }));
    expect(await bootstrap.prepare(owned)).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    rmSync(preferences);
    connect.mockRejectedValueOnce(new Error("authentication failed"));
    await expect(bootstrap.prepare(owned)).rejects.toThrow(/authentication/);
    await expect(bootstrap.prepare(owned)).rejects.toThrow(/not acknowledged/);
    expect(close).toHaveBeenCalledTimes(1);
    rmSync(index);
    await expect(bootstrap.prepare(owned)).rejects.toThrow(/ENOENT/);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("does not let readiness cross an explicit Kernel restart", async () => {
    const { resources, data } = fixture();
    let acknowledge!: (value: { registered: boolean }) => void;
    const accepted = new Promise<{ registered: boolean }>(resolve => { acknowledge = resolve; });
    const register = vi.fn(() => accepted);
    const connect = vi.fn().mockResolvedValue({ harnesses: { register }, close: vi.fn() });
    const bootstrap = packagedHarnessBootstrap({ localPluginDataDir: () => data },
      { packaged: true, resources, executable: "node", connect });
    const pending = bootstrap.prepare(owned);
    bootstrap.reset();
    acknowledge({ registered: true });
    expect(await pending).toBe(false);
    expect(await bootstrap.prepare({ ...owned, token: "c".repeat(64) })).toBe(true);
  });
});

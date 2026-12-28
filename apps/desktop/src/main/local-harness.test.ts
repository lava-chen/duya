import type { BrowserWindow } from "electron";
import { afterEach, test, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { desktopLocalHarnesses } from "./local-harness";
import { checkHarnessCompatibility, desktopLocalHarnessRegistration, withDesktopHarnessRuntime } from "./local-harness-registration";
import { localHarnessDirectoryName } from "@duya/plugin/node";

const native = vi.hoisted(() => ({ pick: vi.fn(), confirm: vi.fn() }));
// Desktop Vite defaults to browser export conditions; exercise the real main-process implementation.
vi.mock("@duya/client/host", async () => ({
  ...await import("../../../../packages/client/src/host/local-harness"),
  ...await import("../../../../packages/client/src/host/installed-app-admission"),
}));
vi.mock("electron", () => ({ dialog: { showOpenDialog: native.pick, showMessageBox: native.confirm } }));

const roots: string[] = [];
afterEach(() => {
  native.pick.mockReset(); native.confirm.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "duya-desktop-harness-"));
  roots.push(base);
  const directory = join(base, "artifact"), dataDir = join(base, "data");
  mkdirSync(directory);
  writeFileSync(join(directory, "duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "local.nativefixture", name: "Native fixture", version: "0.1.0",
    agent: { name: "nativefixture", harnessName: "nativefixture", version: "0.1.0",
      trustTier: "in-process-trusted", entrypoint: { program: "node", args: ["./main.mjs"] },
      protocol: { id: "local.nativefixture/v1" } },
  }));
  writeFileSync(join(directory, "main.mjs"), "// Never executed by this test.\n");
  native.pick.mockResolvedValue({ canceled: false, filePaths: [directory] });
  const window = { isDestroyed: () => false } as BrowserWindow;
  const host = desktopLocalHarnesses(() => window, async () => ({ dataDir, bundledPluginDirs: [] }));
  return { directory, dataDir, host, window };
}

test("native trust confirmation is required, defaults to Cancel, and performs no work on cancellation", async () => {
  const f = fixture();
  native.confirm.mockResolvedValue({ response: 0 });
  expect(await f.host.install()).toBeNull();
  expect(existsSync(f.dataDir)).toBe(false);
  expect(native.confirm).toHaveBeenCalledWith(f.window, expect.objectContaining({ defaultId: 0, cancelId: 0 }));
});
test("confirmed picker installs into the exact shared local store and never runs code", async () => {
  const f = fixture();
  native.confirm.mockResolvedValue({ response: 1 });
  expect(await f.host.install()).toMatchObject({ id: "local.nativefixture" });
  expect(await f.host.list()).toEqual([expect.objectContaining({ id: "local.nativefixture", active: true })]);
});
test("changing picked bytes while the confirmation is open fails closed", async () => {
  const f = fixture();
  native.confirm.mockImplementation(async () => {
    writeFileSync(join(f.directory, "main.mjs"), "// changed during prompt");
    return { response: 1 };
  });
  await expect(f.host.install()).rejects.toThrow("changed after trust approval");
  expect(await f.host.list()).toEqual([]);
});

test("Desktop permits repeated identical selection but refuses replacement", async () => {
  const f = fixture();
  native.confirm.mockResolvedValue({ response: 1 });
  await f.host.install();
  expect(await f.host.install()).toMatchObject({ message: expect.stringContaining("No code or trust was changed") });
  writeFileSync(join(f.directory, "main.mjs"), "// changed after a prior installation");
  await expect(f.host.install()).rejects.toMatchObject({ code: "LOCAL_HARNESS_VERSION_IN_USE_UNVERIFIED" });
  expect(await f.host.list()).toEqual([expect.objectContaining({ id: "local.nativefixture", active: true })]);
});

test("Desktop uninstall removes only the approved local Harness and refuses while a session uses it", async () => {
  const f = fixture();
  native.confirm.mockResolvedValue({ response: 1 });
  await f.host.install();
  let active: string[] = [];
  const guarded = desktopLocalHarnesses(() => f.window, async () => ({ dataDir: f.dataDir, bundledPluginDirs: [] }),
    undefined, async () => active);
  active = ["actor-active"];
  await expect(guarded.mutate("uninstall", "local.nativefixture")).rejects.toThrow("Cannot uninstall");
  expect(await guarded.list()).toHaveLength(1);
  active = [];
  expect(await guarded.mutate("uninstall", "local.nativefixture")).toMatchObject({ message: expect.stringContaining("Uninstalled") });
  expect(await guarded.list()).toEqual([]);
  await expect(guarded.mutate("uninstall", "local.nativefixture")).rejects.toThrow("Only managed local Harnesses");
});

test("Desktop refuses an incompatible Kernel protocol version before trusting the package", async () => {
  const f = fixture();
  writeFileSync(join(f.directory, "duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "local.nativefixture", name: "Native fixture", version: "0.1.0",
    agent: { name: "nativefixture", harnessName: "nativefixture", version: "0.1.0",
      trustTier: "in-process-trusted", minKernelProtocolVersion: "999",
      entrypoint: { program: "node", args: ["./main.mjs"] }, protocol: { id: "local.nativefixture/v1" } },
  }));
  native.confirm.mockResolvedValue({ response: 1 });
  await expect(f.host.install()).rejects.toThrow("requires Kernel protocol version 999");
  expect(native.confirm).not.toHaveBeenCalled();
});

test("only the main native trust receipt can issue one same-artifact App policy; defaults stay closed", async () => {
  const f = fixture();
  writeFileSync(join(f.directory, "duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "local.nativefixture", name: "Native fixture", version: "0.1.0",
    agent: { name: "nativefixture", version: "0.1.0", trustTier: "in-process-trusted",
      entrypoint: { program: "node", args: ["./main.mjs"] }, protocol: { id: "local.nativefixture/v1" } },
    contributes: {
      app: { protocol: "duya.app/v1", commands: ["study.add"], events: ["study.accepted"] },
      ui: { entry: "./index.html", trustTier: "sandbox-iframe", scopes: ["session:own"] },
    },
  }));
  writeFileSync(join(f.directory, "index.html"), "<p>Native selected fixture</p>");
  const scope = async () => ({ dataDir: f.dataDir, bundledPluginDirs: [],
    socketPath: join(f.dataDir, "kernel.sock"), kernelEpoch: "test-epoch" });
  const backend = { canLaunch: vi.fn().mockResolvedValue(true), createPinnedActor: vi.fn().mockResolvedValue("act_test"),
    authorizeActor: vi.fn().mockResolvedValue(true), revokeOwnedActor: vi.fn().mockResolvedValue(undefined), disposeUndelivered: vi.fn().mockResolvedValue(undefined) };
  const host = desktopLocalHarnesses(() => f.window, scope, backend);
  const disabledByDefault = desktopLocalHarnesses(() => f.window, scope);
  expect(await host.issueInstalledAppPolicy("local.nativefixture")).toBeNull();
  native.confirm.mockResolvedValue({ response: 1 });
  await disabledByDefault.install();
  expect(await disabledByDefault.issueInstalledAppPolicy("local.nativefixture")).toBeNull();
  // The existing bytes alone do not transfer native approval to another issuer.
  expect(await host.issueInstalledAppPolicy("local.nativefixture")).toBeNull();
  await host.install();
  const issued = (await host.issueInstalledAppPolicy("local.nativefixture"))!;
  expect(issued.html).toBe("<p>Native selected fixture</p>");
  expect(await host.issueInstalledAppPolicy("local.nativefixture")).toBeNull();
  expect(await issued.policy.readApprovedBinding()).toEqual(issued.policy.binding);
  expect(native.confirm).toHaveBeenLastCalledWith(f.window, expect.objectContaining({
    detail: expect.stringContaining("App commands: study.add"),
  }));
  expect(backend.createPinnedActor).not.toHaveBeenCalled();
  await host.mutate("disable", "local.nativefixture");
  expect(await issued.policy.readApprovedBinding()).toBeNull();
});


test("ordinary manager works with disabled backend and missing or stale socket and absent epoch", async () => {
  const f = fixture();
  native.confirm.mockResolvedValue({ response: 1 });
  const vanished = join(f.dataDir, "vanished.sock");
  const ordinary = desktopLocalHarnesses(() => f.window, async () =>
    ({ dataDir: f.dataDir, bundledPluginDirs: [], socketPath: vanished }));
  expect(await ordinary.list()).toEqual([]);
  expect(await ordinary.install()).toMatchObject({ id: "local.nativefixture" });
  symlinkSync(join(f.dataDir, "another-vanished.sock"), vanished);
  expect(await ordinary.list()).toEqual([expect.objectContaining({ id: "local.nativefixture", active: true })]);
  expect(await ordinary.mutate("disable", "local.nativefixture")).not.toBeNull();
  expect(await ordinary.list()).toEqual([expect.objectContaining({ id: "local.nativefixture", active: false })]);
  expect(await ordinary.issueInstalledAppPolicy("local.nativefixture")).toBeNull();
});

test("desktop-registered node Harnesses run the Electron binary in Node mode", () => {
  const base = { name: "sample", spec: { program: "/opt/DUYA-Preview/duya-preview", args: ["/data/harness.mjs"], cwd: null, env: {} } };
  expect(withDesktopHarnessRuntime(base, "/opt/DUYA-Preview/duya-preview", true).spec.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
  expect(withDesktopHarnessRuntime(base, "/usr/bin/node", true)).toBe(base);
  expect(withDesktopHarnessRuntime(base, "/opt/DUYA-Preview/duya-preview", false)).toBe(base);
});

test("registration status tolerates a fresh Host without plugins.json before the first Harness install", () => {
  const base = mkdtempSync(join(tmpdir(), "duya-desktop-empty-"));
  roots.push(base);
  const scope = { dataDir: base, bundledPluginDirs: [], socketPath: join(base, "kernel.sock"), kernelEpoch: undefined };
  const registration = desktopLocalHarnessRegistration();
  expect(registration.listStatus(scope)).toEqual([]);
});

test("registration status refuses unsupported protocol, missing trust tiers and tampered installed bytes", async () => {
  const f = fixture();
  native.confirm.mockResolvedValue({ response: 1 });
  await f.host.install();
  const registration = desktopLocalHarnessRegistration();
  const scope = { dataDir: f.dataDir, socketPath: join(f.dataDir, "kernel.sock"), bundledPluginDirs: [] };
  expect(registration.listStatus(scope)).toEqual([expect.objectContaining({
    id: "local.nativefixture", launchStatus: { ok: true, harnessName: "nativefixture", protocol: "local.nativefixture/v1" },
  })]);
  const installedManifest = join(f.dataDir, "plugins", localHarnessDirectoryName("local.nativefixture"), "duya-plugin.json");
  const installedBytes = join(f.dataDir, "plugins", localHarnessDirectoryName("local.nativefixture"), "main.mjs");
  writeFileSync(installedBytes, "// tampered after trust\n");
  expect(registration.listStatus(scope)[0]?.launchStatus).toMatchObject({ ok: false, reason: expect.stringContaining("changed after trust") });
  expect(checkHarnessCompatibility({ ...JSON.parse(readFileSync(installedManifest, "utf8")), agent: {
    ...JSON.parse(readFileSync(installedManifest, "utf8")).agent, minKernelProtocolVersion: "999",
  } }, join(f.dataDir, "plugins"), {}, "1")).toMatchObject({ ok: false, reason: expect.stringContaining("Kernel protocol version 999") });
});

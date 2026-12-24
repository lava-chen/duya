import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { localHarnessDirectoryName } from "@duya/plugin/node";
import { inspectLocalHarness, mutateLocalHarness } from "./local-harness.js";
import { createInstalledAppAdmission, type VerifiedInstalledAppLauncher } from "./installed-app-admission.js";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function fixture(extraUi: Record<string, unknown> = {}, legacyApp?: unknown) {
  const root = mkdtempSync(path.join(tmpdir(), "duya-installed-app-"));
  roots.push(root);
  const dir = path.join(root, "artifact");
  mkdirSync(dir);
  const id = "local.inert-app", html = "<p>Exact installed view</p>";
  writeFileSync(path.join(dir, "duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id, version: "0.1.0",
    agent: { name: "inert-app", version: "0.1.0", trustTier: "in-process-trusted",
      entrypoint: { program: "node", args: ["./entry.mjs"] }, protocol: { id: "local.inert-app/v1" } },
    contributes: {
      app: legacyApp ?? { protocol: "duya.app/v1", commands: ["study.add"], events: ["study.accepted"] },
      ui: { entry: "./index.html", trustTier: "sandbox-iframe", scopes: ["session:own"], ...extraUi },
    },
  }));
  writeFileSync(path.join(dir, "entry.mjs"), "throw Error('Fixture artifact must never run');");
  writeFileSync(path.join(dir, "index.html"), html);
  const dataDir = path.join(root, "data");
  const scope = { dataDir, bundledPluginDirs: [], socketPath: path.join(dataDir, "kernel.sock"),
    kernelEpoch: "fixture-1", mutationPolicy: "fresh-only" as const };
  const digest = inspectLocalHarness(dir).integrity;
  await mutateLocalHarness(scope, { kind: "install", directory: dir, approvedIntegrity: digest });
  const installed = path.join(dataDir, "plugins", localHarnessDirectoryName(id));
  const backend = {
    canLaunch: vi.fn<VerifiedInstalledAppLauncher["canLaunch"]>().mockResolvedValue(true),
    createPinnedActor: vi.fn<VerifiedInstalledAppLauncher["createPinnedActor"]>().mockResolvedValue("act_owned"),
    authorizeActor: vi.fn<VerifiedInstalledAppLauncher["authorizeActor"]>().mockResolvedValue(true),
    revokeOwnedActor: vi.fn<VerifiedInstalledAppLauncher["revokeOwnedActor"]>().mockResolvedValue(undefined),
    disposeUndelivered: vi.fn<VerifiedInstalledAppLauncher["disposeUndelivered"]>().mockResolvedValue(undefined),
  };
  return { id, digest, installed, html, scope, backend };
}

test("no backend or no separate native approval issues no App policy", async () => {
  const f = await fixture();
  const absent = createInstalledAppAdmission(async () => f.scope);
  absent.recordNativeApproval(f.scope, f.id, f.digest);
  expect(await absent.issue(f.id)).toBeNull();
  const unapproved = createInstalledAppAdmission(async () => f.scope, f.backend);
  expect(await unapproved.issue(f.id)).toBeNull();
  expect(f.backend.canLaunch).not.toHaveBeenCalled();
});

test("one native receipt issues one same-byte view and globally bounded Actor authority", async () => {
  const f = await fixture();
  const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
  issuer.recordNativeApproval(f.scope, f.id, f.digest);
  const [first, racing] = await Promise.all([issuer.issue(f.id), issuer.issue(f.id)]);
  expect(racing).toBeNull();
  const { policy, html } = first!;
  expect(html).toBe(f.html);
  expect(policy.binding).toEqual({ pluginId: f.id, version: "0.1.0", artifactIntegrity: f.digest,
    htmlSha256: createHash("sha256").update(html).digest("hex") });
  expect(policy.commands).toEqual(["study.add"]);
  expect(policy.events).toEqual(["study.accepted"]);
  await expect(policy.createPinnedActor(policy.binding)).rejects.toThrow("No App Actor admission");
  expect(await Promise.all([policy.consumeCreationAdmission(), policy.consumeCreationAdmission()])).toEqual([true, false]);
  expect(await policy.createPinnedActor(policy.binding)).toBe("act_owned");
  expect(await policy.authorizeActor("act_intruder", policy.binding)).toBe(false);
  expect(await policy.authorizeActor("act_owned", { ...policy.binding, version: "9.0.0" })).toBe(false);
  expect(await policy.authorizeActor("act_owned", policy.binding)).toBe(true);
  expect(f.backend.createPinnedActor).toHaveBeenCalledOnce();
  const [initial] = f.backend.canLaunch.mock.calls[0]!;
  const [spawned] = f.backend.createPinnedActor.mock.calls[0]!;
  expect(initial.approval).toBe(spawned.approval);
  expect(initial.approval).toEqual({
    protocol: "duya.native-app-approval/v1",
    generation: expect.stringMatching(/^[a-f0-9-]{36}$/),
    profile: "local-zero-authority/v1",
    scope: { dataDir: f.scope.dataDir, socketPath: f.scope.socketPath, kernelEpoch: f.scope.kernelEpoch },
    binding: policy.binding,
    harnessEntrySha256: initial.harnessEntrySha256,
  });
  expect(Object.isFrozen(initial.approval)).toBe(true);
  expect(Object.isFrozen(initial.approval.scope)).toBe(true);
  expect(Object.isFrozen(initial.approval.binding)).toBe(true);

  expect(f.backend.createPinnedActor).toHaveBeenCalledWith(expect.objectContaining({
    directory: f.installed, harnessEntry: "entry.mjs", binding: policy.binding,
    harnessEntrySha256: createHash("sha256").update("throw Error('Fixture artifact must never run');").digest("hex"),
  }));
  expect(JSON.stringify({ policy, html })).not.toContain(f.scope.dataDir);
  expect(JSON.stringify({ policy, html })).not.toContain(f.scope.socketPath);
});

test("view bytes, enablement, and Kernel generation drift each revoke existing authority", async () => {
  for (const drift of [
    async (f: Awaited<ReturnType<typeof fixture>>) => writeFileSync(path.join(f.installed, "index.html"), "<p>Drift</p>"),
    async (f: Awaited<ReturnType<typeof fixture>>) => { await mutateLocalHarness(f.scope, { kind: "disable", id: f.id }); },
    async (f: Awaited<ReturnType<typeof fixture>>) => { f.scope.kernelEpoch = "fixture-restarted"; },
  ]) {
    const f = await fixture();
    const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
    issuer.recordNativeApproval(f.scope, f.id, f.digest);
    const { policy } = (await issuer.issue(f.id))!;
    expect(await policy.consumeCreationAdmission()).toBe(true);
    await drift(f);
    expect(await policy.readApprovedBinding()).toBeNull();
    await expect(policy.createPinnedActor(policy.binding)).rejects.toThrow("no longer valid");
    expect(f.backend.createPinnedActor).not.toHaveBeenCalled();
  }
});

test("post-spawn drift disposes an undelivered Actor, never returns its ID", async () => {
  const f = await fixture();
  const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
  issuer.recordNativeApproval(f.scope, f.id, f.digest);
  const { policy } = (await issuer.issue(f.id))!;
  f.backend.createPinnedActor.mockImplementation(async () => {
    issuer.revoke(f.id);
    return "act_not_delivered";
  });
  expect(await policy.consumeCreationAdmission()).toBe(true);
  await expect(policy.createPinnedActor(policy.binding)).rejects.toThrow("did not survive");
  expect(f.backend.disposeUndelivered).toHaveBeenCalledWith("act_not_delivered", expect.any(Object));
  expect(await policy.authorizeActor("act_not_delivered", policy.binding)).toBe(false);
});

test("App policy refuses an otherwise trusted artifact with broader view scopes", async () => {
  const f = await fixture({ scopes: ["session:own", "workspace:read"] });
  const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
  expect(() => issuer.recordNativeApproval(f.scope, f.id, f.digest)).toThrow("outside the bounded App v1 profile");
  expect(await issuer.issue(f.id)).toBeNull();
});


test("legacy unrelated app extension remains installable but cannot opt in", async () => {
  const f = await fixture({}, { customLegacyData: true });
  const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
  expect(() => issuer.recordNativeApproval(f.scope, f.id, f.digest)).toThrow("outside the bounded App v1 profile");
  expect(await issuer.issue(f.id)).toBeNull();
});

test("App admission rejects symlinked views and symlink ancestors, without following the stored target", async () => {
  const leaf = await fixture();
  const actual = path.join(leaf.installed, "index.html");
  renameSync(actual, path.join(leaf.scope.dataDir, "view-real.html"));
  symlinkSync(path.join(leaf.scope.dataDir, "view-real.html"), actual);
  const leafIssuer = createInstalledAppAdmission(async () => leaf.scope, leaf.backend);
  expect(() => leafIssuer.recordNativeApproval(leaf.scope, leaf.id, leaf.digest)).toThrow();
  expect(await leafIssuer.issue(leaf.id)).toBeNull();

  const ancestor = await fixture();
  const parent = path.join(ancestor.scope.dataDir, "plugins");
  const moved = path.join(ancestor.scope.dataDir, "plugins-renamed");
  renameSync(parent, moved);
  symlinkSync(moved, parent);
  const ancestorIssuer = createInstalledAppAdmission(async () => ancestor.scope, ancestor.backend);
  expect(() => ancestorIssuer.recordNativeApproval(ancestor.scope, ancestor.id, ancestor.digest)).toThrow();
  expect(await ancestorIssuer.issue(ancestor.id)).toBeNull();
});

test("App preference read is bounded and rejects symlinks even if they reference exact approved bytes", async () => {
  for (const makeUnsupported of [
    (prefs: string) => writeFileSync(prefs, Buffer.alloc(128 * 1024 + 1)),
    (prefs: string) => {
      renameSync(prefs, prefs + "-elsewhere");
      symlinkSync(prefs + "-elsewhere", prefs);
    },
  ]) {
    const f = await fixture();
    const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
    issuer.recordNativeApproval(f.scope, f.id, f.digest);
    const { policy } = (await issuer.issue(f.id))!;
    makeUnsupported(path.join(f.scope.dataDir, "plugins.json"));
    expect(await policy.readApprovedBinding()).toBeNull();
  }
});

test("revocation invalidates authorization before awaiting a single exact owned Actor stop", async () => {
  const f = await fixture();
  const issuer = createInstalledAppAdmission(async () => f.scope, f.backend);
  issuer.recordNativeApproval(f.scope, f.id, f.digest);
  const { policy } = (await issuer.issue(f.id))!;
  expect(await policy.consumeCreationAdmission()).toBe(true);
  expect(await policy.createPinnedActor(policy.binding)).toBe("act_owned");
  let done!: () => void;
  f.backend.revokeOwnedActor.mockImplementation(() => new Promise<void>(resolve => { done = resolve; }));
  const first = issuer.revoke(f.id);
  const second = issuer.revoke(f.id);
  expect(await policy.authorizeActor("act_owned", policy.binding)).toBe(false);
  expect(f.backend.revokeOwnedActor).toHaveBeenCalledExactlyOnceWith("act_owned", expect.any(Object));
  done();
  await Promise.all([first, second]);
  await issuer.revoke(f.id);
  expect(f.backend.revokeOwnedActor).toHaveBeenCalledOnce();
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPackage } from "@electron/asar";
import { acceptedAssetNames, checkReleaseVersion, requireCandidateVersion } from "./check-release-version.mjs";

async function fixture(t, desktop = "0.1.0", cli = "0.1.0") {
  const root = await mkdtemp(join(tmpdir(), "duya release contract "));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, version] of [["desktop", desktop], ["cli", cli]]) {
    await mkdir(join(root, "apps", name), { recursive: true });
    await writeFile(join(root, "apps", name, "package.json"), JSON.stringify({ name: `@duya/${name}`, version }));
  }
  return root;
}

async function fixtureCli(root, { inner = "0.1.0", asset = "duya-cli-0.1.0-darwin-x64.tar.gz" } = {}) {
  const staged = join(root, "duya-cli");
  await mkdir(staged, { recursive: true });
  if (inner !== null) await writeFile(join(staged, "VERSION"), inner + "\n");
  await writeFile(join(staged, "fixture.txt"), "not executable");
  execFileSync("tar", ["-czf", join(root, asset), "-C", root, "duya-cli"]);
  return join(root, asset);
}

async function fixtureDesktop(root, innerVersion = "0.1.0", assetVersion = "0.1.0") {
  const resources = join(root, "resources");
  const payload = join(root, "asar contents");
  await mkdir(resources);
  await mkdir(payload);
  const manifest = { name: "@duya/desktop", version: innerVersion };
  await writeFile(join(payload, "package.json"), JSON.stringify(manifest));
  await createPackage(payload, join(resources, "app.asar"));
  const artifact = join(root, `DUYA-${assetVersion}-x64.dmg`);
  // The contract checks staged metadata, not whether the DMG is mountable.
  await writeFile(artifact, "fixture: checked by the independent DMG installer gate");
  return { artifact, resources };
}

test("accepts the explicit 0.1.0 source baseline and either correctly scoped component tag", async t => {
  const root = await fixture(t);
  for (const component of ["desktop", "cli"]) {
    const tag = `${component}/v0.1.0`;
    assert.deepEqual(await checkReleaseVersion({ root, phase: "source", version: "0.1.0", component, tag }),
      { phase: "source", version: "0.1.0", tag });
  }
});

test("rejects mixed Desktop and CLI source versions even when selected tag matches", async t => {
  const root = await fixture(t, "0.8.1", "0.1.0");
  await assert.rejects(checkReleaseVersion({ root, phase: "source", version: "0.1.0", component: "cli", tag: "cli/v0.1.0" }),
    /apps\/desktop\/package.json version must be 0.1.0/);
});

test("rejects missing, wrong-prefix and wrong-version tags at the publish gate", async t => {
  const root = await fixture(t);
  const common = { root, phase: "publish", component: "desktop", version: "0.1.0" };
  await assert.rejects(checkReleaseVersion(common), /requires an explicit matching release tag/);
  for (const tag of ["", "cli/v0.1.0", "desktop/v0.8.1", "desktop/v0.1.0-rc.1", "v0.1.0", "refs/tags/desktop/v0.1.0"]) {
    await assert.rejects(checkReleaseVersion({ ...common, tag }), /Invalid release tag/);
  }
});

test("keeps the existing canonical prerelease convention but rejects unsafe or ambiguous versions", () => {
  assert.equal(requireCandidateVersion("0.1.0-rc.1"), "0.1.0-rc.1");
  for (const value of [undefined, "v0.1.0", "0.1", "00.1.0", "0.1.0-rc.01", "0.1.0+build", "0.1.0\n", "0.1.0 ../"])
    assert.throws(() => requireCandidateVersion(value), /exact MAJOR/);
});

test("does not silently alias x64 and ARM64 or Windows installation formats", () => {
  assert.deepEqual(acceptedAssetNames("cli", "win32", "x64", "0.1.0"), ["duya-cli-0.1.0-win-x64.tar.gz"]);
  assert.deepEqual(acceptedAssetNames("desktop", "darwin", "arm64", "0.1.0"), ["DUYA-0.1.0-arm64.dmg", "DUYA-0.1.0-arm64.zip"]);
  assert.deepEqual(acceptedAssetNames("desktop", "linux", "x64", "0.1.0"),
    ["DUYA-0.1.0-x86_64.AppImage", "DUYA-0.1.0-amd64.deb", "DUYA-0.1.0-x86_64.rpm"]);
  assert.throws(() => acceptedAssetNames("desktop", "darwin", "aarch64", "0.1.0"), /native/);
});

test("reads the exact CLI archive member and fails for a filename-only rename", async t => {
  const root = await fixture(t);
  const common = { root, phase: "publish", component: "cli", tag: "cli/v0.1.0", version: "0.1.0", platform: "darwin", arch: "x64" };
  const artifact = await fixtureCli(root);
  assert.equal((await checkReleaseVersion({ ...common, artifact })).asset, "duya-cli-0.1.0-darwin-x64.tar.gz");
  await assert.rejects(checkReleaseVersion({ ...common, artifact, arch: "arm64" }), /Unexpected release asset name/);
  await fixtureCli(root, { inner: "0.8.1" });
  await assert.rejects(checkReleaseVersion({ ...common, artifact }), /CLI archive VERSION version must be 0.1.0/);
});

test("rejects missing CLI VERSION inside a correctly named archive", async t => {
  const root = await fixture(t);
  const artifact = await fixtureCli(root, { inner: null });
  await assert.rejects(checkReleaseVersion({
    root, phase: "artifact", component: "cli", version: "0.1.0", platform: "darwin", arch: "x64", artifact,
  }), /tar/);
});

test("reads installed Desktop ASAR version, not the outer filename", async t => {
  const root = await fixture(t);
  const common = { root, phase: "artifact", component: "desktop", version: "0.1.0", platform: "darwin", arch: "x64" };
  const verified = await fixtureDesktop(root);
  assert.equal((await checkReleaseVersion({ ...common, ...verified })).asset, "DUYA-0.1.0-x64.dmg");
  await assert.rejects(checkReleaseVersion({ ...common, artifact: verified.artifact }), /needs --resources/);
  const staleRoot = await fixture(t);
  const stale = await fixtureDesktop(staleRoot, "0.8.1");
  await assert.rejects(checkReleaseVersion({ ...common, ...stale }), /Installed Desktop ASAR package.json version must be 0.1.0/);
});

test("source phase cannot return an artifact for unchecked installer metadata", async t => {
  const root = await fixture(t);
  await assert.rejects(checkReleaseVersion({
    root, phase: "source", version: "0.1.0", artifact: "/tmp/build.exe",
  }), /does not validate artifact options/);
});

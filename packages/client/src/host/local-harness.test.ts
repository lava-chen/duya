import { afterEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLocalHarness, listManagedLocalHarnesses, mutateLocalHarness } from "./local-harness.js";
import { localHarnessDirectoryName } from "@duya/plugin/node";

const faults = vi.hoisted(() => ({ failPreferenceRename: false }));
vi.mock("node:fs/promises", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, rename: async (source: string, target: string) => {
    if (faults.failPreferenceRename && target.endsWith("plugins.json")) throw new Error("fixture: write failed");
    return real.rename(source, target);
  } };
});
const temporary: string[] = [];
afterEach(() => {
  faults.failPreferenceRename = false;
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "duya-shared-harness-"));
  temporary.push(root);
  const directory = join(root, "artifact");
  mkdirSync(directory);
  const dataDir = join(root, "data");
  const id = "local.p0fixture";
  writeFileSync(join(directory, "duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id, name: "P0 fixture", version: "0.1.0",
    agent: { name: "p0fixture", harnessName: "p0fixture", version: "0.1.0", trustTier: "in-process-trusted",
      entrypoint: { program: "node", args: ["./main.mjs"] }, protocol: { id: "local.p0fixture/v1" } },
  }));
  writeFileSync(join(directory, "main.mjs"), "// v1\n");
  const options = { dataDir, bundledPluginDirs: [] };
  return { directory, dataDir, options, id,
    installed: join(dataDir, "plugins", localHarnessDirectoryName(id)),
    approved: () => ({ kind: "install" as const, directory, approvedIntegrity: inspectLocalHarness(directory).integrity }),
  };
}

test("explicit approved artifact is copied and resolved; enable/disable/remove share the same store", async () => {
  const f = fixture();
  expect(await mutateLocalHarness(f.options, f.approved())).toMatchObject({ id: f.id });
  expect(listManagedLocalHarnesses(f.options)).toEqual([expect.objectContaining({ id: f.id, active: true })]);
  await mutateLocalHarness(f.options, { kind: "disable", id: f.id });
  expect(listManagedLocalHarnesses(f.options)[0]?.active).toBe(false);
  await mutateLocalHarness(f.options, { kind: "enable", id: f.id });
  expect(listManagedLocalHarnesses(f.options)[0]?.active).toBe(true);
  await mutateLocalHarness(f.options, { kind: "uninstall", id: f.id });
  expect(listManagedLocalHarnesses(f.options)).toEqual([]);
  expect(JSON.parse(readFileSync(join(f.dataDir, "plugins.json"), "utf8")).trusted).toEqual([]);
});

test("artifact changes after approval cannot add trust or replace existing bits", async () => {
  const f = fixture();
  const approved = f.approved();
  await mutateLocalHarness(f.options, approved);
  writeFileSync(join(f.directory, "main.mjs"), "// changed\n");
  await expect(mutateLocalHarness(f.options, approved)).rejects.toThrow("changed after trust approval");
  expect(readFileSync(join(f.installed, "main.mjs"), "utf8")).toBe("// v1\n");
});

test("failed preference commit restores replaced directory and previous approval", async () => {
  const f = fixture();
  await mutateLocalHarness(f.options, f.approved());
  const before = readFileSync(join(f.dataDir, "plugins.json"), "utf8");
  writeFileSync(join(f.directory, "main.mjs"), "// v2\n");
  faults.failPreferenceRename = true;
  await expect(mutateLocalHarness(f.options, f.approved())).rejects.toThrow("fixture: write failed");
  expect(readFileSync(join(f.installed, "main.mjs"), "utf8")).toBe("// v1\n");
  expect(readFileSync(join(f.dataDir, "plugins.json"), "utf8")).toBe(before);
});

test("existing cross-process transaction marker blocks any replacement", async () => {
  const f = fixture();
  mkdirSync(join(f.dataDir, "local-harness.lock"), { recursive: true });
  await expect(mutateLocalHarness(f.options, f.approved())).rejects.toMatchObject({ code: "EEXIST" });
  expect(listManagedLocalHarnesses(f.options)).toEqual([]);
});

test("protected bundled IDs cannot be replaced", async () => {
  const f = fixture();
  await expect(mutateLocalHarness({ ...f.options, reservedPluginIds: [f.id] }, f.approved()))
    .rejects.toThrow("Another installation already declares");
});

test("fresh-only reinstall of identical bytes is a no-op for install inode and trust", async () => {
  const f = fixture();
  const options = { ...f.options, mutationPolicy: "fresh-only" as const };
  const approved = f.approved();
  await mutateLocalHarness(options, approved);
  await mutateLocalHarness(options, { kind: "disable", id: f.id });
  const before = readFileSync(join(f.dataDir, "plugins.json"), "utf8");
  const beforeInode = (await import("node:fs")).statSync(join(f.installed, "main.mjs")).ino;
  expect(await mutateLocalHarness(options, approved)).toMatchObject({ message: expect.stringContaining("No code or trust was changed") });
  expect((await import("node:fs")).statSync(join(f.installed, "main.mjs")).ino).toBe(beforeInode);
  expect(readFileSync(join(f.dataDir, "plugins.json"), "utf8")).toBe(before);
  expect(listManagedLocalHarnesses(options)[0]?.active).toBe(false);
});

test("fresh-only never replaces or removes bytes, even with new explicit digest approval", async () => {
  const f = fixture();
  const options = { ...f.options, mutationPolicy: "fresh-only" as const };
  await mutateLocalHarness(options, f.approved());
  const before = readFileSync(join(f.dataDir, "plugins.json"), "utf8");
  writeFileSync(join(f.directory, "main.mjs"), "// v2\n");
  await expect(mutateLocalHarness(options, f.approved())).rejects.toMatchObject({
    code: "LOCAL_HARNESS_VERSION_IN_USE_UNVERIFIED",
  });
  await expect(mutateLocalHarness(options, { kind: "uninstall", id: f.id })).rejects.toMatchObject({
    code: "LOCAL_HARNESS_VERSION_IN_USE_UNVERIFIED",
  });
  expect(readFileSync(join(f.installed, "main.mjs"), "utf8")).toBe("// v1\n");
  expect(readFileSync(join(f.dataDir, "plugins.json"), "utf8")).toBe(before);
});

test("fresh-only checks destination again after approval/lock; another installation wins unmodified", async () => {
  const f = fixture();
  const options = { ...f.options, mutationPolicy: "fresh-only" as const };
  const delayedApproval = f.approved();
  const competing = join(f.directory, "..", "competing");
  mkdirSync(competing);
  writeFileSync(join(competing, "duya-plugin.json"), readFileSync(join(f.directory, "duya-plugin.json")));
  writeFileSync(join(competing, "main.mjs"), "// concurrent winner\n");
  await mutateLocalHarness(options, { kind: "install", directory: competing, approvedIntegrity: inspectLocalHarness(competing).integrity });
  await expect(mutateLocalHarness(options, delayedApproval)).rejects.toMatchObject({
    code: "LOCAL_HARNESS_VERSION_IN_USE_UNVERIFIED",
  });
  expect(readFileSync(join(f.installed, "main.mjs"), "utf8")).toBe("// concurrent winner\n");
});

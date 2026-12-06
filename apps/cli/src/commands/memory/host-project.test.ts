import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, chmod, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadHostMemoryProject } from "./host-project.js";

describe("trusted project memory policy", () => {
  const dirs: string[] = [];
  afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))); });
  async function fixture() {
    const root = await mkdtemp(path.join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "duya-memory-policy-"));
    dirs.push(root);
    const data = path.join(root, "host");
    const workspace = path.join(root, "project");
    const other = path.join(root, "other");
    const policy = path.join(data, "memory-projects.json");
    const dir = path.join(data, "memory");
    const db = path.join(dir, "demo.sqlite");
    await Promise.all([mkdir(workspace), mkdir(other), mkdir(dir, { recursive: true, mode: 0o700 })]);
    const rule = { id: "demo", owner: "test-owner", workspace };
    await writeFile(policy, JSON.stringify({ projects: [rule] }), { mode: 0o600 });
    await writeFile(db, "", { mode: 0o600 });
    return { data, workspace, other, policy, rule, db };
  }

  it("binds a canonical workspace to an operator-owned database", async () => {
    const { data, workspace, db } = await fixture();
    await expect(loadHostMemoryProject(data, "demo", workspace)).resolves.toMatchObject({
      workspace, database: db, scope: { kind: "project", owner: "test-owner", project: "demo" },
    });
  });

  it("rejects other workspaces and ambiguous project rules", async () => {
    const { data, workspace, other, policy, rule } = await fixture();
    await expect(loadHostMemoryProject(data, "demo", other)).rejects.toThrow("not authorized for this workspace");
    await writeFile(policy, JSON.stringify({ projects: [rule, rule] }));
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("not uniquely authorized");
    await writeFile(policy, JSON.stringify({ projects: [rule, { ...rule, id: "other-project" }] }));
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("more than one project policy");
  });

  it("rejects weak permissions and database aliases", async () => {
    const { data, workspace, policy, db } = await fixture();
    await chmod(policy, 0o644);
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("owner-only");
    await chmod(policy, 0o600);
    await symlink(db, db + "-wal");
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("sidecar");
  });
});

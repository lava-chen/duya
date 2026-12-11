import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, chmod, symlink, link, unlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { authorizeHostMemoryActorProject, hostProjectMemoryBinding, loadHostMemoryProject, openHostMemoryStore } from "./host-project.js";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { ActorRecord } from "@duya-ai/protocol";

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

  it("rejects a workspace nested inside the protected memory directory", async () => {
    const { data, policy, rule } = await fixture();
    const workspace = path.join(data, "memory", "nested-workspace");
    await mkdir(workspace);
    await writeFile(policy, JSON.stringify({ projects: [{ ...rule, workspace }] }));
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("must not overlap");
  });

  it("rejects weak permissions and database aliases", async () => {
    const { data, workspace, policy, db } = await fixture();
    await chmod(policy, 0o644);
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("owner-only");
    await chmod(policy, 0o600);
    await symlink(db, db + "-wal");
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("sidecar");
  });

  it("rejects a database hard link reachable from the workspace", async () => {
    const { data, workspace, db } = await fixture();
    const alias = path.join(workspace, "alias.sqlite");
    await link(db, alias);
    await expect(loadHostMemoryProject(data, "demo", workspace)).rejects.toThrow("without hard links");
    await unlink(alias);
    await expect(loadHostMemoryProject(data, "demo", workspace)).resolves.toMatchObject({ database: db });
  });

  it("rechecks Actor workspace and Harness authorization against the current Host policy", async () => {
    const { data, workspace, other, policy, rule } = await fixture();
    const actor = { harness_spec: { type: "template", name: "allowed-harness" },
      environment: createLocalWorkspaceBinding(workspace), metadata: {},
      mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }] } as unknown as ActorRecord;
    const allowed = (candidate: Pick<ActorRecord, "harness_spec">) => candidate.harness_spec.type === "template" &&
      candidate.harness_spec.name === "allowed-harness";
    await expect(authorizeHostMemoryActorProject(data, actor, allowed)).resolves.toMatchObject({ workspace });
    await expect(authorizeHostMemoryActorProject(data, actor, () => false)).resolves.toBeUndefined();
    await expect(authorizeHostMemoryActorProject(data, { ...actor, environment: createLocalWorkspaceBinding(workspace, "host") }, allowed))
      .resolves.toBeUndefined();
    await expect(authorizeHostMemoryActorProject(data, { ...actor,
      mounts: [{ virtual_path: "/workspace", host_path: other, mode: "read_write" }] }, allowed)).resolves.toBeUndefined();
    await expect(authorizeHostMemoryActorProject(data, { ...actor, metadata: { duya_memory_scope: "wrong" } }, allowed))
      .resolves.toBeUndefined();
    await writeFile(policy, JSON.stringify({ projects: [] }));
    await expect(authorizeHostMemoryActorProject(data, actor, allowed)).resolves.toBeUndefined();
    await writeFile(policy, JSON.stringify({ projects: [rule] }));
    await expect(authorizeHostMemoryActorProject(data, actor, allowed)).resolves.toMatchObject({ workspace });
  });

  it("defaults to no contribution and applies independent per-Harness and per-session policy", async () => {
    const { data, workspace, policy, rule } = await fixture();
    const load = () => loadHostMemoryProject(data, "demo", workspace);
    expect((await load()).contribution?.allows("duya-coding", "act_A")).toBe(false);
    await writeFile(policy, JSON.stringify({ projects: [{ ...rule,
      memory_contribution: { harnesses: ["duya-coding"], excluded_sessions: ["act_B"] } }] }));
    const project = await load();
    expect(project.contribution?.allows("duya-coding", "act_A")).toBe(true);
    expect(project.contribution?.allows("other-harness", "act_A")).toBe(false);
    expect(project.contribution?.allows("duya-coding", "act_B")).toBe(false);
    await writeFile(policy, JSON.stringify({ projects: [rule] }));
    expect(project.contribution?.allows("duya-coding", "act_A")).toBe(false);
    await writeFile(policy, JSON.stringify({ projects: [{ ...rule, memory_contribution: { harnesses: "*" } }] }));
    await expect(load()).rejects.toThrow("Invalid memory contribution identifiers");
  });

  it("invalidates an authorized project binding when Host policy changes", async () => {
    const { data, workspace, policy, rule } = await fixture();
    const project = await loadHostMemoryProject(data, "demo", workspace);
    const store = openHostMemoryStore(project);
    try {
      const binding = hostProjectMemoryBinding(project, store, { bindingId: "project", scopeId: "demo",
        actions: new Set(["startup", "wiki"]) });
      expect(binding.isAuthorized?.()).toBe(true);
      await writeFile(policy, JSON.stringify({ projects: [] }));
      expect(binding.isAuthorized?.()).toBe(false);
      await writeFile(policy, JSON.stringify({ projects: [rule] }));
      expect(binding.isAuthorized?.()).toBe(true);
    } finally { store.close(); }
  });
});

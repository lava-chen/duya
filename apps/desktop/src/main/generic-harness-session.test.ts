import { describe, expect, it, vi } from "vitest";
import type { LocalHarnessInspection } from "@duya/plugin/node";
import type { CreateSessionInput } from "@duya/plugin/session";
import { createGenericHarnessSession } from "./generic-harness-session";

const harness: LocalHarnessInspection = {
  id: "example", name: "Example", version: "1", harnessName: "example", protocolId: "example/v1",
  trustTier: "local", entrypoint: { program: "node", args: ["./harness.mjs"] },
  requires: { models: ["*"] }, workerCount: 0, integrity: "sha256-original", approval: "approved", sourceDir: "/example",
};
const input: CreateSessionInput = { harnessSpec: { type: "template", name: "example" }, protocol: "example/v1", grants: [] };
const result = { actor_id: "actor", status: "CREATED" as const, cp_seq: 0 };
const workspace = () => { throw new Error("unexpected workspace"); };

describe("generic Harness model admission", () => {
  it("asks and grants only default completion for the new Actor", async () => {
    const spawn = vi.fn(async () => result);
    const confirm = vi.fn(async () => true);
    await expect(createGenericHarnessSession({ ...input, mounts: [{ virtual_path: "/bad", host_path: "/bad", mode: "read_write" }],
      metadata: { untrusted: true } }, { resolve: () => harness, confirm, spawn, workspace })).resolves.toEqual(result);
    expect(confirm).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]![0].grants).toEqual([expect.objectContaining({
      resource_pattern: "/models/default", actions: ["complete"], policy: "allow",
    })]);
    expect(spawn.mock.calls[0]![0]).not.toHaveProperty("mounts");
    expect(spawn.mock.calls[0]![0]).not.toHaveProperty("metadata");
  });
  it("does not spawn on refusal, changed artifact, or supplied grants", async () => {
    const spawn = vi.fn(async () => result);
    await expect(createGenericHarnessSession(input, { resolve: () => harness, confirm: async () => false, spawn, workspace })).rejects.toThrow(/not approved/);
    const resolve = vi.fn().mockReturnValueOnce(harness).mockReturnValueOnce({ ...harness, integrity: "changed" });
    await expect(createGenericHarnessSession(input, { resolve, confirm: async () => true, spawn, workspace })).rejects.toThrow(/changed/);
    await expect(createGenericHarnessSession({ ...input, grants: [{} as never] }, { resolve: () => harness, confirm: async () => true, spawn, workspace })).rejects.toThrow(/grants/);
    expect(spawn).not.toHaveBeenCalled();
  });
  it("leaves unrelated and model-free sessions on their existing path", async () => {
    const spawn = vi.fn(async () => result);
    const confirm = vi.fn(async () => true);
    await expect(createGenericHarnessSession(input, { resolve: () => undefined, confirm, spawn, workspace })).resolves.toBeNull();
    await expect(createGenericHarnessSession(input, { resolve: () => ({ ...harness, requires: {} }), confirm, spawn, workspace })).resolves.toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
});

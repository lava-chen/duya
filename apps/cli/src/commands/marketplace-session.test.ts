import { expect, it, vi } from "vitest";
import type { CreateSessionInput } from "@duya/plugin/session";
import { createLocalWorkspaceBinding } from "@duya/client";
import { withMarketplaceSkills } from "./marketplace-session.js";

const kit = {
  virtual_path: "/agent/marketplace/com.duya.documents/skills",
  host_path: "/tmp/duya/plugins/com.duya.documents/skills",
  mode: "read_only" as const,
};
const base: CreateSessionInput = {
  harnessSpec: { type: "template", name: "duya-coding" },
  environment: createLocalWorkspaceBinding("/tmp/workspace"),
  mounts: [{ virtual_path: "/workspace", host_path: "/tmp/workspace", mode: "read_write" }],
};

it("attaches enabled skill mounts to new local sessions without mutating input", async () => {
  const result = await withMarketplaceSkills(base, async () => [kit]);
  expect(result.mounts).toEqual([...base.mounts!, kit]);
  expect(base.mounts).toHaveLength(1);
});

it("does not mask an existing mount or touch remote session inputs", async () => {
  const occupied: CreateSessionInput = { ...base, mounts: [...base.mounts!, {
    virtual_path: "/agent/marketplace", host_path: "/tmp/explicit", mode: "read_only",
  }] };
  expect(await withMarketplaceSkills(occupied, async () => [kit])).toBe(occupied);
  const remote = { ...base, environment: { ...base.environment!,
    environment: { kind: "ssh", id: "some-remote" } } } as CreateSessionInput;
  const mounts = vi.fn(async () => [kit]);
  expect(await withMarketplaceSkills(remote, mounts)).toBe(remote);
  expect(mounts).not.toHaveBeenCalled();
});

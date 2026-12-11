// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import { upgradeFolderVault, type VaultClient } from "./folder-vault.js";

describe("existing notebook vault file management", () => {
  const folder = "/repo/vault";
  function fixture(path = folder) {
    const chooseDirectory = vi.fn();
    const host = {
      canCreateLocalSessions: true, bridge: { chooseDirectory }, sessions: { workspaceBinding: vi.fn() },
    } as unknown as HostContext;
    const createSession = vi.fn(async () => ({ actor_id: "v2" }));
    const listWorkspaceFiles = vi.fn(async () => ({ entries: [], next_cursor: null }));
    const client = {
      createSession, listWorkspaceFiles, listSessionSummaries: async () => [{
        actorId: "v1", harnessName: "duya-notebook", protocol: "duya.notebook/v1",
        title: "Notebook folder vault (files v1)", workspace: path, environmentKind: "local", status: "ACTIVE",
      }],
    } as unknown as VaultClient;
    return { host, client, chooseDirectory, createSession, listWorkspaceFiles };
  }
  it("uses the authorized current folder without reopening the system picker", async () => {
    const { host, client, chooseDirectory, createSession, listWorkspaceFiles } = fixture();
    await expect(upgradeFolderVault(host, client, { path: folder, actorId: "v1" }))
      .resolves.toEqual({ path: folder, actorId: "v2", manageFiles: true });
    expect(chooseDirectory).not.toHaveBeenCalled();
    expect(listWorkspaceFiles).toHaveBeenCalledWith("v1", "");
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      mounts: [{ host_path: folder, mode: "read_write", virtual_path: "/workspace" }],
      grants: [expect.objectContaining({ actions: ["write", "stat", "rename", "mkdir"] })],
    }));
  });
  it("does not bind a path without a matching active vault", async () => {
    const { host, client, createSession } = fixture("/repo/other");
    await expect(upgradeFolderVault(host, client, { path: folder, actorId: "v1" })).rejects.toThrow("no longer open");
    expect(createSession).not.toHaveBeenCalled();
  });
});

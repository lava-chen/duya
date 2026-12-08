import { describe, expect, it, vi } from "vitest";
import type { MarketplaceListing } from "@duya/plugin";
import { runMarketplaceCommand } from "./marketplace.js";

const current: MarketplaceListing = {
  id: "com.duya.documents", version: "0.2.0", name: "Documents", publisher: "Duya",
  description: "Create local Word documents", kind: "skill-pack", availability: "installable",
};
const legacy: MarketplaceListing = {
  id: "com.duya.canvas", version: "0.4.0", name: "Canvas\u001b[2J", publisher: "Duya",
  description: "A legacy app\u202e", kind: "legacy", availability: "migration-required",
  reason: "Requires the new capability bridge.",
};

describe("duya plugin marketplace", () => {
  it("searches by multiple tokens and shows migration details without raw terminal controls", async () => {
    const service = { list: vi.fn(async () => [current, legacy]), install: vi.fn(async () => {}) };
    const write = vi.fn();
    await runMarketplaceCommand(service, ["list", "word", "duya"], write);
    expect(write.mock.calls).toEqual([["com.duya.documents\t0.2.0\tDocuments\tavailable\n"]]);
    write.mockClear();
    await runMarketplaceCommand(service, ["show", legacy.id], write);
    expect(write.mock.calls[0]?.[0]).toContain("Requires the new capability bridge.");
    expect(write.mock.calls[0]?.[0]).not.toMatch(/[\u001b\u202e]/u);
    expect(service.install).not.toHaveBeenCalled();
  });

  it("requires the exact displayed ID and version; refuses legacy or installed alternate versions", async () => {
    const service = { list: vi.fn(async () => [current, legacy]), install: vi.fn(async () => {}) };
    const write = vi.fn();
    await expect(runMarketplaceCommand(service, ["install", current.id], write)).rejects.toThrow("Usage:");
    await expect(runMarketplaceCommand(service, ["install", current.id, "9.9.9"], write)).rejects.toThrow("not found");
    await expect(runMarketplaceCommand(service, ["install", legacy.id, legacy.version], write)).rejects.toThrow("capability bridge");
    service.list.mockResolvedValueOnce([{ ...current, installedVersion: "0.1.0" }]);
    await expect(runMarketplaceCommand(service, ["install", current.id, current.version], write)).rejects.toThrow("Changing installed versions");
    await runMarketplaceCommand(service, ["install", current.id, current.version], write);
    expect(service.install.mock.calls).toEqual([[current.id, current.version]]);
    expect(write.mock.calls[0]?.[0]).toMatch(/Installed.*locally/);
  });
});

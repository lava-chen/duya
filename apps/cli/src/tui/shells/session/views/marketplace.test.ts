import { describe, expect, it, vi } from "vitest";
import type { MarketplaceListing } from "@duya/plugin";
import { stripAnsi, visibleWidth } from "../../../theme.js";
import { MarketplaceBrowser } from "./marketplace.js";

const docs: MarketplaceListing = {
  id: "com.duya.documents", version: "0.2.0", name: "文档 Documents",
  description: "Create Word documents", publisher: "Duya", kind: "skill-pack", availability: "installable",
};
const canvas: MarketplaceListing = {
  id: "com.duya.canvas", version: "0.4.0", name: "Canvas", description: "Canvas",
  publisher: "Duya", kind: "legacy", availability: "migration-required", reason: "Needs a new bridge",
};

describe("terminal marketplace browser", () => {
  it("filters, inspects, confirms an exact version and refreshes installed state", async () => {
    let installed = false;
    const port = {
      list: vi.fn(async () => [canvas, installed ? { ...docs, installedVersion: docs.version } : docs]),
      install: vi.fn(async () => { installed = true; }),
    };
    const view = new MarketplaceBrowser(port, () => {});
    const render = () => stripAnsi(view.render(72, 12, "dark"));
    await view.open();
    expect(render()).toContain("migration required");
    view.insertText("word");
    await view.handleKey({ name: "space", sequence: " " });
    view.insertText("duya");
    expect(render()).toContain("Search: word duya");
    expect(render()).not.toContain("Canvas");
    await view.handleKey({ name: "return" });
    expect(render()).toContain(docs.id);
    await view.handleKey({ sequence: "i" });
    expect(render()).toContain(`Install ${docs.id} @ ${docs.version}`);
    expect(port.install).not.toHaveBeenCalled();
    await view.handleKey({ sequence: "n" });
    expect(port.install).not.toHaveBeenCalled();
    await view.handleKey({ sequence: "i" });
    await view.handleKey({ sequence: "y" });
    expect(port.install.mock.calls).toEqual([[docs.id, docs.version]]);
    await vi.waitFor(() => expect(render()).toContain("skill-pack · installed"));
    expect(port.list).toHaveBeenCalledTimes(2);
    expect(await view.handleKey({ name: "escape" })).toBe(false);
    expect(await view.handleKey({ name: "escape" })).toBe(true);
  });

  it("keeps migration gated, strips terminal control characters, and fits a narrow terminal", async () => {
    const service = {
      list: vi.fn(async () => [{ ...canvas, description: "Canvas\u001b[2J" }]),
      install: vi.fn(async () => {}),
    };
    const view = new MarketplaceBrowser(service, () => {});
    await view.open();
    await view.handleKey({ name: "enter" });
    const text = stripAnsi(view.render(40, 12, "light"));
    expect(text).toContain("Needs a new bridge");
    expect(text).not.toContain("\u001b");
    expect(text.split("\n").every(line => visibleWidth(line) <= 40)).toBe(true);
    await view.handleKey({ sequence: "i" });
    await view.handleKey({ sequence: "y" });
    expect(service.install).not.toHaveBeenCalled();
  });

  it("shows an install failure without changing the installed state", async () => {
    const port = {
      list: vi.fn(async () => [docs]),
      install: vi.fn(async () => { throw new Error("Package checksum mismatch"); }),
    };
    const view = new MarketplaceBrowser(port, () => {});
    await view.open();
    await view.handleKey({ name: "enter" });
    await view.handleKey({ sequence: "i" });
    await view.handleKey({ sequence: "y" });
    const render = () => stripAnsi(view.render(72, 12, "dark"));
    await vi.waitFor(() => expect(render()).toContain("Package checksum mismatch"));
    const text = render();
    expect(text).toContain("skill-pack · available");
  });
});

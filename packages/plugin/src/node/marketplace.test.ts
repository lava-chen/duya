import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMarketplaceService, marketplaceSkillMounts, OFFICIAL_MARKETPLACE_URL } from "./marketplace.js";
import { MarketplaceArtifactSchema, MarketplaceCatalogSchema } from "../marketplace.js";

let dataDir: string;
const id = "duya-official.documents";
const version = "0.2.0";
const url = "https://example.test/official/marketplace-v1.json";
const kind = "skill-pack";
const path = "skills/docx/SKILL.md";
const asset = "---\nname: docx\ndescription: Office test.\n---\n# Test\n";
const hash = (source: string) => createHash("sha256").update(source).digest("hex");

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), "duya-marketplace-")); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

function fixture(opts: { manifest?: object; files?: Array<{ path: string; source: string; bytes: number; sha256: string }>; asset?: string;
  kind?: "sandbox-view" | "skill-pack"; indexBody?: string; checksum?: string; version?: string } = {}) {
  const selectedKind = opts.kind ?? kind;
  const manifest = { schemaVersion: 1, id, version: opts.version ?? version, name: "Documents",
    marketplace: { publisher: "duya-official", kind: selectedKind }, assets: { skillsDir: "skills" }, ...opts.manifest };
  const index = JSON.stringify({ schemaVersion: 1, manifest,
    files: opts.files ?? [{ path, source: "plugins/documents/" + path, bytes: Buffer.byteLength(asset), sha256: hash(asset) }] });
  const catalog = JSON.stringify({ schemaVersion: 1, id: "duya-official", name: "Official", plugins: [{
    id, version: opts.version ?? version, name: "Documents", description: "Documents and PDFs.", publisher: "duya-official",
    kind: selectedKind, availability: "installable", contributions: ["skill"], readme: "# Documents\n\nA short guide.", artifact: { path: "packages/documents.json", bytes: Buffer.byteLength(index), sha256: opts.checksum ?? hash(index) },
  }] });
  const routes: Record<string, string> = {
    "/official/marketplace-v1.json": catalog,
    "/official/packages/documents.json": opts.indexBody ?? index,
    ["/official/plugins/documents/" + path]: opts.asset ?? asset,
  };
  const fetchMock = vi.fn<typeof fetch>(async input => {
    const route = routes[new URL(String(input)).pathname];
    return route === undefined ? new Response(null, { status: 404 }) : new Response(route);
  });
  return { service: createMarketplaceService({ dataDir, catalogUrl: url, fetch: fetchMock }), fetchMock, routes };
}

describe("Marketplace v1", () => {
  it("installs into the existing plug-in directory, deduplicates the same version and respects enabled preferences", async () => {
    const { service, fetchMock } = fixture();
    const [listing] = await service.list();
    expect(listing).toMatchObject({ id, kind, availability: "installable", contributions: ["skill"], readme: "# Documents\n\nA short guide." });
    expect(listing).not.toHaveProperty("artifact");
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
    await service.install(id, version);
    const dir = join(dataDir, "plugins", "market-" + id);
    expect(await readFile(join(dir, path), "utf8")).toBe(asset);
    expect((await service.list())[0]?.installedVersion).toBe(version);
    expect(await marketplaceSkillMounts(dataDir)).toEqual([
      { virtual_path: `/agent/marketplace/${id}/skills`, host_path: join(dir, "skills"), mode: "read_only" },
    ]);
    await service.install(id, version);
    await writeFile(join(dataDir, "plugins.json"), JSON.stringify({ disabled: [id] }));
    expect(await marketplaceSkillMounts(dataDir)).toEqual([]);
    const newer = fixture({ version: "0.3.0" }).service;
    await expect(newer.install(id, "0.3.0")).rejects.toThrow("cannot replace");
    expect(await readdir(dataDir)).toEqual(["plugins", "plugins.json"]);
  });

  it.each([true, false])("installs mixed skills and unprivileged UI atomically (valid declaration: %s)", async valid => {
    const html = valid ? '<script type="application/json" id="duya-workbench-ui">{"version":1,"views":[],"tokens":{"accent":"#234"}}</script>' : "<p>Legacy UI</p>";
    const file = (path: string, data: string) => ({path, source: "plugins/documents/" + path, bytes: Buffer.byteLength(data), sha256: hash(data)});
    const { service, routes } = fixture({
      kind: "sandbox-view",
      manifest: { contributes: { ui: { entry: "app.html", trustTier: "sandbox-iframe" } } },
      files: [file(path, asset), file("app.html", html)],
    });
    routes["/official/plugins/documents/app.html"] = html;
    if (!valid) {
      await expect(service.install(id, version)).rejects.toThrow("valid workbench declaration");
      expect(await readdir(join(dataDir, "plugins"))).toEqual([]);
      return;
    }
    await service.install(id, version);
    const dir = join(dataDir, "plugins", "market-" + id);
    expect(await readFile(join(dir, "app.html"), "utf8")).toBe(html);
    expect(await marketplaceSkillMounts(dataDir)).toEqual([
      { virtual_path: `/agent/marketplace/${id}/skills`, host_path: join(dir, "skills"), mode: "read_only" },
    ]);
  });

  it("uses an explicit local catalog without trying the network and rejects local symlink escapes", async () => {
    const { routes } = fixture();
    const source = join(dataDir, "source");
    for (const [key, body] of Object.entries(routes)) {
      const dest = join(source, key.slice("/official/".length));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, body);
    }
    const network = vi.fn<typeof fetch>();
    const service = createMarketplaceService({ dataDir: join(dataDir, "install"), catalogFile: join(source, "marketplace-v1.json"), fetch: network });
    expect((await service.list())[0]?.id).toBe(id);
    const skill = join(source, "plugins", "documents", path);
    await rm(skill);
    const outside = join(dataDir, "outside");
    await writeFile(outside, asset);
    await symlink(outside, skill);
    await expect(service.install(id, version)).rejects.toThrow("escapes");
    expect(network).not.toHaveBeenCalled();
  });

  it.each([
    ["package checksum", { checksum: "a".repeat(64) }, /index checksum/u],
    ["file checksum", { asset: asset.replace("Test", "Fake") }, /file checksum/u],
    ["privileged agent", { manifest: { agent: { name: "external", version, entrypoint: { program: "node", args: [] },
      protocol: { id: "test/v1" } } } }, /executable host contributions/u],
    ["privileged UI", { manifest: { contributes: { ui: { entry: "app.html", trustTier: "in-process-trusted" } } } }, /may not include UI/u],
    ["forged identity", { manifest: { id: "builtin:duya-coding" } }, /identity/u],
  ])("fails closed on %s, leaving no staging residue", async (_, options, message) => {
    await expect(fixture(options).service.install(id, version)).rejects.toThrow(message);
    expect(await readdir(dataDir)).toEqual(["plugins"]);
    expect(await readdir(join(dataDir, "plugins"))).toEqual([]);
  });

  it("validates path collisions and catalog namespaces", () => {
    const entry = { path, source: path, bytes: 12, sha256: hash(asset) };
    for (const invalid of ["../SKILL.md", "C:/evil", "skills/docx/CON.txt", "duya-plugin.json", path.toUpperCase(), "skills/docx"]) {
      expect(MarketplaceArtifactSchema.safeParse({ schemaVersion: 1, manifest: {}, files: [entry, { ...entry, path: invalid }] }).success).toBe(false);
    }
    expect(MarketplaceCatalogSchema.safeParse({ schemaVersion: 1, id: "duya-official", name: "Official", plugins: [{
      id: "another.documents", version, name: "Documents", description: "Legacy", publisher: "duya-official",
      availability: "migration-required", kind: "legacy", reason: "Legacy",
    }] }).success).toBe(false);
  });

  it("browses the old official catalog on 404 but will not install from it", async () => {
    const testFetch = vi.fn<typeof fetch>(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/marketplace.json")) return Response.json({ name: "duya-official", plugins: [{ name: "documents", category: "productivity" }] });
      if (path.endsWith("/plugin.json")) return Response.json({ version, description: "Old documents", interface: { displayName: "Documents" } });
      return new Response(null, { status: 404 });
    });
    const service = createMarketplaceService({ dataDir, catalogUrl: OFFICIAL_MARKETPLACE_URL, fetch: testFetch });
    expect((await service.list())[0]).toMatchObject({ id, version, kind: "legacy", availability: "migration-required" });
    await expect(service.install(id, version)).rejects.toThrow("404");
    expect(await readdir(dataDir)).toEqual([]);
  });
});

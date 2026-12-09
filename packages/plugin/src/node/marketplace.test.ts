import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMarketplaceService, marketplaceConnectors, marketplaceSkillMounts, OFFICIAL_MARKETPLACE_URL } from "./marketplace.js";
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
  it("lists only packaged skill documents, checks preview integrity, and writes nothing", async () => {
    const second = "skills/check/SKILL.md";
    const secondBody = "# Verify this document";
    const file = (path: string, contents: string) => ({ path, source: "plugins/documents/" + path,
      bytes: Buffer.byteLength(contents), sha256: hash(contents) });
    const { service, routes, fetchMock } = fixture({
      files: [file(path, asset), file(second, secondBody), file("skills/docx/run.sh", "echo test")],
    });
    routes["/official/plugins/documents/" + second] = secondBody;
    expect(await service.listSkills(id, version)).toEqual({
      total: 2, items: [
        { key: "check", name: "check", description: "" },
        { key: "docx", name: "docx", description: "Office test." },
      ],
    });
    expect(fetchMock.mock.calls).toHaveLength(4); // Only the two selected SKILL.md files, not scripts.
    expect((await service.listSkills(id, version, 1)).items.map(entry => entry.key)).toEqual(["docx"]);
    expect(await service.readSkill(id, version, "check")).toBe(secondBody);
    await expect(service.readSkill(id, version, "../run")).rejects.toThrow("Invalid Marketplace skill");
    await expect(service.readSkill(id, version, "run")).rejects.toThrow("Unknown Marketplace skill");
    routes["/official/plugins/documents/" + second] = secondBody.replace("Verify", "Modify");
    await expect(service.readSkill(id, version, "check")).rejects.toThrow("checksum");
    expect(await readdir(dataDir)).toEqual([]);
  });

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

  it("uses the previous capability catalog only when the new official URL returns 404", async () => {
    const current = new URL(OFFICIAL_MARKETPLACE_URL);
    const older = new URL("marketplace-v2.json", current);
    const testFetch = vi.fn<typeof fetch>(async input => String(input) === older.href
      ? Response.json({ schemaVersion: 2, id: "duya-official", name: "Official", plugins: [] })
      : new Response(null, { status: 404 }));
    const service = createMarketplaceService({ dataDir, catalogUrl: current.href, fetch: testFetch });
    await expect(service.list()).resolves.toEqual([]);
    expect(testFetch.mock.calls.map(([request]) => String(request))).toEqual([current.href, older.href]);
    testFetch.mockReset().mockResolvedValue(new Response(null, { status: 403 }));
    await expect(service.list()).rejects.toThrow("403");
    expect(testFetch).toHaveBeenCalledTimes(1);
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

describe("Marketplace host-owned connectors", () => {
  const github = "duya-official.github";
  const githubDir = () => join(dataDir, "plugins", "market-" + github);
  const manifest = { schemaVersion: 1, id: github, name: "GitHub", version: "0.2.0",
    marketplace: { publisher: "duya-official", kind: "connector" }, contributes: { connector: "github" } };
  function connector(extra: object = {}, files: unknown[] = [], schemaVersion = 2) {
    const body = JSON.stringify({ schemaVersion: 1, manifest: { ...manifest, ...extra }, files });
    const index = { schemaVersion, id: "duya-official", name: "Official", plugins: [{
      id: github, version: manifest.version, name: "GitHub", description: "Read repositories.", publisher: "duya-official",
      kind: "connector", contributions: ["mcp"], availability: "installable",
      artifact: { path: "github.json", bytes: Buffer.byteLength(body), sha256: hash(body) },
    }] };
    const fetcher = vi.fn<typeof fetch>(async url => new URL(String(url)).pathname.endsWith("github.json")
      ? new Response(body) : Response.json(index));
    return createMarketplaceService({ dataDir, catalogUrl: url, fetch: fetcher });
  }

  it("installs the connector manifest without downloading executable files or mounting skills", async () => {
    const service = connector();
    await service.install(github, manifest.version);
    expect(JSON.parse(await readFile(join(githubDir(), "duya-plugin.json"), "utf8"))).toEqual(manifest);
    expect((await readdir(githubDir())).sort()).toEqual([".duya-marketplace.json", "duya-plugin.json"]);
    expect(await service.listSkills(github, manifest.version)).toEqual({ total: 0, items: [] });
    expect(await marketplaceSkillMounts(dataDir)).toEqual([]);
  });

  it("migrates a recognized Marketplace skill pack and does not touch account storage", async () => {
    const old = { ...manifest, version: "0.1.0", marketplace: { ...manifest.marketplace, kind: "skill-pack" },
      contributes: undefined, assets: { skillsDir: "skills" } };
    await mkdir(join(githubDir(), dirname(path)), { recursive: true });
    await writeFile(join(githubDir(), "duya-plugin.json"), JSON.stringify(old));
    await writeFile(join(githubDir(), ".duya-marketplace.json"), JSON.stringify({ id: github, version: old.version, sha256: hash("old") }));
    await writeFile(join(githubDir(), path), asset);
    const account = join(dataDir, "remote-mcp-connections.json");
    await writeFile(account, "account-fixture");
    await connector().install(github, manifest.version);
    expect(await marketplaceSkillMounts(dataDir)).toEqual([]);
    expect(await readFile(account, "utf8")).toBe("account-fixture");
    const backup = (await readdir(dataDir)).find(name => name.startsWith(".marketplace-github-backup-"))!;
    expect(await readFile(join(dataDir, backup, "previous", path), "utf8")).toBe(asset);
  });

  it("does not replace a local plug-in posing as the previous marketplace version", async () => {
    await mkdir(githubDir(), { recursive: true });
    const original = JSON.stringify({ ...manifest, version: "0.1.0" });
    await writeFile(join(githubDir(), "duya-plugin.json"), original);
    await expect(connector().install(github, manifest.version)).rejects.toThrow("cannot replace");
    expect(await readFile(join(githubDir(), "duya-plugin.json"), "utf8")).toBe(original);
  });

  it("rejects unreviewed modes, payloads, and v1 connectors", async () => {
    await expect(connector({ contributes: { connector: "custom" } }).install(github, manifest.version)).rejects.toThrow();
    await expect(connector({ contributes: { connector: "clickup" } }).install(github, manifest.version)).rejects.toThrow("host connector");
    await expect(connector({}, [{ path: "run.js", source: "run.js", bytes: 4, sha256: hash("evil") }])
      .install(github, manifest.version)).rejects.toThrow("host connector");
    await expect(connector({}, [], 1).list()).rejects.toThrow("Unsupported host-owned connector");
  });
});

describe("Official declarative connector packages", () => {
  const published = new URL("marketplace-v4.json", OFFICIAL_MARKETPLACE_URL).href;
  const declaration = { transport: "streamable-http", url: "https://mcp.notion.com/mcp", auth: { registration: "auto" } };
  function service(source: string, config: unknown = declaration, version = "0.1.0") {
    const pkg = { schemaVersion: 1, id: "duya-official.notion", version, name: "Notion",
      marketplace: { publisher: "duya-official", kind: "connector" }, contributes: { connector: config } };
    const artifact = JSON.stringify({ schemaVersion: 1, manifest: pkg, files: [] });
    const index = { schemaVersion: 3, id: "duya-official", name: "Official", plugins: [{
      id: pkg.id, version, name: "Notion", description: "Official Notion MCP", publisher: "duya-official", kind: "connector",
      contributions: ["mcp"], availability: "installable", artifact: { path: "notion.json", bytes: Buffer.byteLength(artifact), sha256: hash(artifact) },
    }] };
    return createMarketplaceService({ dataDir, catalogUrl: source, fetch: async input =>
      new URL(String(input)).pathname.endsWith("/notion.json") ? new Response(artifact) : Response.json(index) });
  }
  const installPath = () => join(dataDir, "plugins", "market-duya-official.notion", "duya-plugin.json");
  it("loads a Marketplace-only provider, ignores modified files, and honors plugin disable", async () => {
    await service(published).install("duya-official.notion", "0.1.0");
    expect(await marketplaceConnectors(dataDir)).toMatchObject([{ id: "notion", declaration }]);
    const original = await readFile(installPath(), "utf8");
    await writeFile(installPath(), original.replace("mcp.notion.com", "another.example.com"));
    expect(await marketplaceConnectors(dataDir)).toEqual([]);
    await writeFile(installPath(), original);
    await writeFile(join(dataDir, "plugins.json"), JSON.stringify({ disabled: ["duya-official.notion"] }));
    expect(await marketplaceConnectors(dataDir)).toEqual([]);
  });
  it("binds new releases to an updated fingerprint without touching credentials", async () => {
    await service(published).install("duya-official.notion", "0.1.0");
    const before = (await marketplaceConnectors(dataDir))[0]!.fingerprint;
    const tokenFile = join(dataDir, "remote-mcp-connections.json");
    await writeFile(tokenFile, "unchanged");
    await service(published, { ...declaration, url: "https://mcp.notion.com/changed" }, "0.2.0").install("duya-official.notion", "0.2.0");
    expect((await marketplaceConnectors(dataDir))[0]!.fingerprint).not.toBe(before);
    expect(await readFile(tokenFile, "utf8")).toBe("unchanged");
  });
  it("rejects spoofed official publishers, unsafe URLs and credentials in declarations", async () => {
    await expect(service("https://mirror.example.com/marketplace-v4.json").install("duya-official.notion", "0.1.0")).rejects.toThrow("untrusted");
    for (const config of [
      { ...declaration, url: "https://127.0.0.1/mcp" },
      { ...declaration, url: "https://mcp.notion.com:4000/mcp" },
      { ...declaration, auth: { registration: "auto", clientSecret: "not-permitted" } },
      { ...declaration, auth: { registration: "broker", clientId: "public", tokenEndpoint: "http://example.com", brokerUrl: "https://anywhere.example.com" } },
      { ...declaration, headers: { Authorization: "not-permitted" } },
    ]) await expect(service(published, config).install("duya-official.notion", "0.1.0")).rejects.toThrow();
    expect(await marketplaceConnectors(dataDir)).toEqual([]);
  });
});

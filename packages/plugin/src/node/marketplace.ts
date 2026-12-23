import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readWorkbenchUiDeclaration } from "../workbench-ui.js";
import { splitSkillDocument } from "../skill-document.js";
import { parsePluginManifest } from "../manifest.js";
import {
  MarketplaceArtifactSchema, MarketplaceCatalogSchema, MarketplacePluginIdSchema, MarketplaceVersionSchema,
  hostConnectorForPlugin, MarketplaceConnectorSchema, MAX_MARKETPLACE_INDEX, type MarketplaceArtifact, type MarketplaceCatalog, type MarketplacePort, type MarketplaceSkillsPort,
} from "../marketplace.js";

export const OFFICIAL_MARKETPLACE_URL = "https://raw.githubusercontent.com/duya-ai/duya-marketplace/main/marketplace-v3.json";
const officialV3 = new URL(OFFICIAL_MARKETPLACE_URL);
const officialV4 = new URL("marketplace-v4.json", officialV3);
const officialV2 = new URL("marketplace-v2.json", OFFICIAL_MARKETPLACE_URL);
const officialV1 = new URL("marketplace-v1.json", OFFICIAL_MARKETPLACE_URL);
// The one official catalog chain, shared by the in-app service and Web:
// v4 is current; v3, v2, then v1 are only 404 fallbacks, in order.
const officialCatalogChain = [officialV4, officialV3, officialV2, officialV1];
const manifestFile = "duya-plugin.json";
const receiptFile = ".duya-marketplace.json";
function fail(message: string): never { throw new Error(message); }
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const readUtf8 = new TextDecoder("utf-8", { fatal: true });
const json = (data: Uint8Array): unknown => JSON.parse(readUtf8.decode(data));
class MarketplaceDownloadError extends Error {
  constructor(readonly status: number) {
    super(`Marketplace download failed (HTTP ${status}) or exceeds its size limit`);
  }
}
async function downloadBounded(fetcher: typeof fetch, url: URL, max: number, exact?: number) {
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  const length = response.headers.get("content-length");
  if (!response.ok || !response.body || (length && Number(length) > max)) {
    await response.body?.cancel();
    throw new MarketplaceDownloadError(response.status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      count += chunk.value.byteLength;
      if (count > max) fail("Marketplace download exceeds its size limit");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel(); }
  if (exact !== undefined && count !== exact) fail("Marketplace download size does not match the index");
  return Buffer.concat(chunks, count);
}

// Browse-only legacy source, shared by the service and Web. No legacy
// policy can authorize installation; entries are migration-required.
async function legacyCatalog(download: (url: URL, max: number) => Promise<Buffer>, base: URL): Promise<MarketplaceCatalog> {
  const legacy = json(await download(new URL("marketplace.json", base), MAX_MARKETPLACE_INDEX)) as
    { name?: unknown; plugins?: unknown };
  if (legacy?.name !== "duya-official" || !Array.isArray(legacy.plugins) || legacy.plugins.length > 100) {
    return fail("Invalid official legacy catalog");
  }
  const rows: unknown[] = [];
  for (let offset = 0; offset < legacy.plugins.length; offset += 8) {
    rows.push(...await Promise.all(legacy.plugins.slice(offset, offset + 8).map(async raw => {
      const item = raw as { name?: unknown; category?: unknown } | null;
      if (typeof item?.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(item.name)) fail("Invalid legacy catalog entry");
      const id = `duya-official.${item.name}`;
      const meta = json(await download(new URL(`plugins/${item.name}/.duya-plugin/plugin.json`, base), MAX_MARKETPLACE_INDEX)) as
        { version?: unknown; description?: unknown; interface?: { displayName?: unknown } };
      return { id, version: meta.version, name: meta.interface?.displayName ?? item.name, description: meta.description ?? item.name,
        category: item.category, publisher: "duya-official", availability: "migration-required", kind: "legacy",
        reason: "The published catalog still uses the legacy package format. Install after the current format is published." };
    })));
  }
  return MarketplaceCatalogSchema.parse({ schemaVersion: 1, id: "duya-official", name: "Duya Official", plugins: rows });
}

/**
 * Load the official catalog for browsing (Web list, previews): the shared
 * v4 -> v3 -> v2 -> v1 chain, falling back only on 404. Any other failure
 * (403, invalid payload, network) throws so the caller can retry; it never
 * silently serves an older catalog. If every version 404s, the legacy
 * browse-only catalog is returned, exactly as the in-app service does.
 */
export async function loadOfficialMarketplaceCatalog(fetcher: typeof fetch = fetch): Promise<MarketplaceCatalog> {
  for (const url of officialCatalogChain) {
    try {
      return MarketplaceCatalogSchema.parse(json(await downloadBounded(fetcher, url, MAX_MARKETPLACE_INDEX)));
    } catch (error) {
      if (!(error instanceof MarketplaceDownloadError) || error.status !== 404) throw error;
    }
  }
  return legacyCatalog((url, max) => downloadBounded(fetcher, url, max), new URL("./", officialV4));
}

type Installable = Extract<MarketplaceCatalog["plugins"][number], { availability: "installable" }>;

function validateManifest(artifact: MarketplaceArtifact, listing: Installable, trustDeclaration: boolean) {
  const manifest = parsePluginManifest(artifact.manifest);
  const present = new Map(artifact.files.map(file => [file.path, file.bytes]));
  if (manifest.id !== listing.id || manifest.version !== listing.version || manifest.marketplace?.kind !== listing.kind ||
      manifest.marketplace.publisher !== listing.publisher) fail("Package identity does not match the catalog");
  if (manifest.agent || manifest.contracts || manifest.dependencies?.length || manifest.optionalDependencies?.length ||
      manifest.contributes?.providers?.length || manifest.contributes?.workerHarnesses?.length ||
      manifest.contributes?.tui || manifest.contributes?.themes?.length) fail("This marketplace format does not install executable host contributions");

  const ui = manifest.contributes?.ui;
  if (listing.kind === "connector") {
    const connector = hostConnectorForPlugin(listing.id, listing.publisher);
    const declaration = manifest.contributes?.connector;
    if (!connector || !declaration || (typeof declaration === "string" ? declaration !== connector : !trustDeclaration) ||
        ui || manifest.assets || present.size) fail("Invalid host connector package or untrusted Marketplace declaration");
    return manifest;
  }
  if (manifest.contributes?.connector || !present.size) fail("Connector contribution requires a connector package");
  const hasSkills = manifest.assets?.skillsDir === "skills";
  const skills = hasSkills ? artifact.files.filter(file => /^skills\/[A-Za-z0-9_-]+\//u.test(file.path)) : [];
  if (manifest.assets?.skillsDir && !hasSkills) fail("Unsupported Marketplace skill root");
  if (hasSkills && !skills.some(file => /^skills\/[^/]+\/SKILL\.md$/u.test(file.path) && file.bytes > 0 && file.bytes <= 65536)) {
    fail("Skill packs must contain skills/<name>/SKILL.md");
  }
  if (skills.some(file => /(?:^|\/)(?:\.|node_modules\/)/u.test(file.path))) fail("Hidden files and node_modules are not allowed in skill packs");

  if (listing.kind === "skill-pack") {
    if (!hasSkills || ui || skills.length !== present.size) fail("Skill packs must contain skills/<name>/SKILL.md and may not include UI");
  } else {
    if (!ui || ui.trustTier !== "sandbox-iframe" || ui.scopes?.length ||
        !ui.entry.endsWith(".html") || !present.has(ui.entry) || present.get(ui.entry)! > 512 * 1024 || ui.icon ||
        ui.assets?.some(asset => !present.has(asset) || !/\.(?:m?js|css)$/u.test(asset))) {
      fail("Marketplace views must use an unprivileged sandbox and declare local HTML/JS/CSS");
    }
    if (hasSkills && ui.assets?.length) fail("Mixed skill and UI packages currently support declarative workbench UI only");
    const files = [ui.entry, ...(ui.assets ?? [])];
    const allPaths = [...files, ...skills.map(file => file.path)];
    if (allPaths.length !== present.size || new Set(allPaths).size !== present.size ||
        files.reduce((sum, path) => sum + present.get(path)!, 0) > 4 * 1024 * 1024) {
      fail("Unexpected or oversized sandbox assets");
    }
  }
  return manifest; // Persist the parsed allowlisted shape, never the raw manifest.
}

async function optionalStat(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
async function readSmallJson(path: string) {
  const stat = await optionalStat(path);
  if (!stat?.isFile() || stat.size > MAX_MARKETPLACE_INDEX) return undefined;
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export function createMarketplaceService(options: { dataDir: string; catalogUrl?: string; catalogFile?: string; fetch?: typeof fetch }): MarketplacePort & MarketplaceSkillsPort {
  const plugins = join(resolve(options.dataDir), "plugins");
  const configuredUrl = options.catalogUrl ?? (process.env.DUYA_MARKETPLACE_CATALOG_URL?.trim() || officialV4.href);
  const catalogFile = options.catalogFile ?? (options.catalogUrl === undefined ? process.env.DUYA_MARKETPLACE_CATALOG_FILE?.trim() : undefined);
  const catalog = catalogFile ? pathToFileURL(resolve(catalogFile)) : new URL(configuredUrl);
  if ((!catalogFile && catalog.protocol !== "https:") || catalog.username || catalog.password || catalog.search || catalog.hash) {
    fail("The marketplace catalog must be a trusted HTTPS URL without credentials or query parameters");
  }
  const base = new URL("./", catalog);
  const fetcher = options.fetch ?? fetch;
  const trustDeclaration = !catalogFile && catalog.href === officialV4.href;
  const inFlight = new Set<string>();
  async function download(url: URL, max: number, exact?: number) {
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) fail("Marketplace download is outside the configured catalog source");
    if (catalogFile) {
      const sourceRoot = await realpath(fileURLToPath(base));
      const source = await realpath(fileURLToPath(url));
      const rel = relative(sourceRoot, source);
      if (!rel || isAbsolute(rel) || rel.startsWith("..")) fail("Local marketplace file escapes the chosen catalog directory");
      const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > max || (exact !== undefined && stat.size !== exact)) fail("Local marketplace file exceeds its declared size");
        const buffer = Buffer.alloc(stat.size + 1);
        let count = 0;
        while (count < buffer.length) {
          const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
          if (!bytesRead) break;
          count += bytesRead;
        }
        if (count !== stat.size) fail("Local marketplace file changed while reading");
        return buffer.subarray(0, count);
      } finally { await handle.close(); }
    }
    return downloadBounded(fetcher, url, max, exact);
  }
  const load = async () => {
    try { return MarketplaceCatalogSchema.parse(json(await download(catalog, MAX_MARKETPLACE_INDEX))); }
    catch (error) {
      // Only the official v4/v3 entry points walk the shared chain, and
      // only on 404; every other failure surfaces for retry.
      const start = officialCatalogChain.findIndex(url => url.href === catalog.href);
      if (start < 0 || start > 1 || catalogFile ||
          !(error instanceof MarketplaceDownloadError) || error.status !== 404) throw error;
      for (const url of officialCatalogChain.slice(start + 1)) {
        try { return MarketplaceCatalogSchema.parse(json(await download(url, MAX_MARKETPLACE_INDEX))); }
        catch (older) { if (!(older instanceof MarketplaceDownloadError) || older.status !== 404) throw older; }
      }
      throw error;
    }
  };
  async function loadForBrowsing(): Promise<MarketplaceCatalog> {
    try { return await load(); }
    catch (error) {
      if ((!trustDeclaration && configuredUrl !== OFFICIAL_MARKETPLACE_URL) || catalogFile ||
          !(error instanceof MarketplaceDownloadError) || error.status !== 404) throw error;
    }
    return legacyCatalog(download, base);
  }
  const targetFor = (id: string) => join(plugins, `market-${id}`);
  const installed = async (id: string) => {
    const target = targetFor(id);
    if (!(await optionalStat(target))?.isDirectory()) return;
    const receipt = await readSmallJson(join(target, receiptFile));
    const manifest = await readSmallJson(join(target, manifestFile));
    if (receipt?.id === id && receipt?.version === manifest?.version && manifest?.id === id) return manifest?.version as string;
  };
  async function rejectDuplicate(id: string) {
    for (const entry of await readdir(plugins, { withFileTypes: true })) {
      if (!entry.isDirectory() || join(plugins, entry.name) === targetFor(id)) continue;
      if ((await readSmallJson(join(plugins, entry.name, manifestFile)))?.id === id ||
          (await readSmallJson(join(plugins, entry.name, "manifest.json")))?.id === id) fail("A local plug-in already uses this ID");
    }
  }
  async function readArtifact(listing: Installable) {
    const bytes = await download(new URL(listing.artifact.path, base), listing.artifact.bytes, listing.artifact.bytes);
    if (sha256(bytes) !== listing.artifact.sha256) fail("Marketplace package index checksum mismatch");
    const artifact = MarketplaceArtifactSchema.parse(json(bytes));
    return { artifact, manifest: validateManifest(artifact, listing, trustDeclaration) };
  }
  async function skillEntries(inputId: string, inputVersion: string) {
    const id = MarketplacePluginIdSchema.parse(inputId);
    const version = MarketplaceVersionSchema.parse(inputVersion);
    const index = await load();
    const listing = index.plugins.find(item => item.id === id && item.version === version);
    if (listing?.availability !== "installable") return fail("This version is not available for preview");
    const { artifact, manifest } = await readArtifact(listing);
    const entries = new Map<string, MarketplaceArtifact["files"][number]>();
    if (manifest.assets?.skillsDir === "skills") for (const file of artifact.files) {
      const name = /^skills\/([A-Za-z0-9_-]+)\/SKILL\.md$/u.exec(file.path)?.[1];
      if (name && file.bytes > 0 && file.bytes <= 65536) entries.set(name, file);
    }
    return entries;
  }
  async function readSkillEntry(entry: MarketplaceArtifact["files"][number]) {
    const data = await download(new URL(entry.source, base), 65536, entry.bytes);
    if (sha256(data) !== entry.sha256) fail("Marketplace file checksum mismatch");
    return readUtf8.decode(data);
  }
  return {
    async listSkills(id, version, offset = 0) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 512) return fail("Invalid Marketplace skill offset");
      const entries = [...await skillEntries(id, version)].sort(([a], [b]) => a.localeCompare(b, "en"));
      const items = await Promise.all(entries.slice(offset, offset + 5).map(async ([key, entry]) => {
        const { name, description } = splitSkillDocument(await readSkillEntry(entry));
        return { key, name: name?.slice(0, 120) || key, description: description?.replace(/\s+/gu, " ").slice(0, 500) ?? "" };
      }));
      return { items, total: entries.length };
    },
    async readSkill(id, version, skill) {
      if (typeof skill !== "string" || !/^[A-Za-z0-9_-]{1,220}$/u.test(skill)) return fail("Invalid Marketplace skill");
      const entry = (await skillEntries(id, version)).get(skill);
      if (!entry) return fail("Unknown Marketplace skill");
      return readSkillEntry(entry);
    },
    async list() {
      const index = await loadForBrowsing();
      return Promise.all(index.plugins.map(async item => {
        const { id, version, name, description, publisher, category, availability, kind, contributions, readme } = item;
        return { id, version, name, description, publisher, category, availability, kind, contributions, readme,
          ...(availability === "migration-required" ? { reason: item.reason } : {}),
          installedVersion: await installed(id),
          ...(index.schemaVersion === 3 && kind === "connector" && trustDeclaration ? { canUpdateConnector: true } : {}) };
      }));
    },
    async install(inputId, inputVersion) {
      const id = MarketplacePluginIdSchema.parse(inputId);
      const version = MarketplaceVersionSchema.parse(inputVersion);
      if (inFlight.has(id)) fail("This plug-in already has an installation in progress");
      inFlight.add(id);
      let temporary: string | undefined;
      try {
        const index = await load();
        const listing = index.plugins.find(item => item.id === id && item.version === version);
        if (!listing || listing.availability !== "installable") return fail("This version is not available for installation");
        const root = dirname(plugins);
        await mkdir(root, { recursive: true, mode: 0o700 });
        await mkdir(plugins, { recursive: true, mode: 0o700 });
        if (!(await lstat(plugins)).isDirectory()) fail("Plug-in directory must not be a symbolic link");
        const target = targetFor(id);
        const existing = await optionalStat(target);
        const current = existing ? await installed(id) : undefined;
        if (current === version) return;
        const canMigrate = listing.kind === "connector" && id === "duya-official.github" &&
          current === "0.1.0" && version === "0.2.0" &&
          (await readSmallJson(join(target, manifestFile)))?.marketplace &&
          parsePluginManifest(await readSmallJson(join(target, manifestFile))).marketplace?.kind === "skill-pack";
        await rejectDuplicate(id);
        const { artifact, manifest } = await readArtifact(listing);
        const isDeclaration = typeof manifest.contributes?.connector === "object";
        const canUpdate = canMigrate || Boolean(current && isDeclaration && listing.kind === "connector" && trustDeclaration);
        if (existing && !canUpdate) fail("Plug-in already exists; this version cannot replace a local install");
        temporary = await mkdtemp(join(root, ".marketplace-stage-"));
        const staging = temporary;
        // Allocate only a small fixed number of concurrent bounded downloads.
        for (let i = 0; i < artifact.files.length; i += 8) {
          const batch = await Promise.allSettled(artifact.files.slice(i, i + 8).map(async file => {
            const data = await download(new URL(file.source, base), file.bytes, file.bytes);
            if (sha256(data) !== file.sha256) fail(`Marketplace file checksum mismatch: ${file.path}`);
            const text = readUtf8.decode(data);
            if (manifest.assets?.skillsDir && file.path === manifest.contributes?.ui?.entry &&
                !readWorkbenchUiDeclaration(text)) fail("Mixed skill and UI packages require a valid workbench declaration");
            const dest = join(staging, file.path);
            await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
            await writeFile(dest, data, { flag: "wx", mode: 0o600 });
          }));
          const rejected = batch.find(result => result.status === "rejected");
          if (rejected?.status === "rejected") throw rejected.reason;
        }
        const manifestText = JSON.stringify(manifest);
        await writeFile(join(staging, manifestFile), manifestText, { flag: "wx", mode: 0o600 });
        await writeFile(join(staging, receiptFile), JSON.stringify({ id, version, sha256: listing.artifact.sha256,
          ...(isDeclaration && trustDeclaration ? { connectorSource: officialV4.href, manifestSha256: sha256(Buffer.from(manifestText)) } : {}) }),
        { flag: "wx", mode: 0o600 });
        await rejectDuplicate(id);
        if (canUpdate) {
          const latest = await optionalStat(target);
          if (!latest || latest.ino !== existing?.ino || latest.dev !== existing.dev || await installed(id) !== current) {
            fail("The existing plug-in installation changed during the update");
          }
          // Keep previous files outside the plugin search path; credentials are stored separately.
          const backup = await mkdtemp(join(root, canMigrate ? ".marketplace-github-backup-" : ".marketplace-replace-"));
          const preserved = join(backup, "previous");
          await rename(target, preserved);
          try { await rename(staging, target); }
          catch (error) { await rename(preserved, target); throw error; }
          if (!canMigrate) await rm(backup, { recursive: true, force: true });
        } else {
          if (await optionalStat(target)) fail("Plug-in was installed by another process");
          await rename(staging, target);
        }
        temporary = undefined;
      } finally {
        try { if (temporary) await rm(temporary, { recursive: true, force: true }); }
        finally { inFlight.delete(id); }
      }
    },
  };
}

/** Only the declared skill directory is mounted, never the market receipt or the plug-in root. */
export async function marketplaceSkillMounts(dataDir: string) {
  const root = resolve(dataDir);
  const plugins = join(root, "plugins");
  if (!(await optionalStat(plugins))?.isDirectory()) return [];
  const prefsPath = join(root, "plugins.json");
  const prefs = await readSmallJson(prefsPath);
  if (!prefs && await optionalStat(prefsPath)) return [];
  const ids = (name: string) => {
    const value = prefs?.[name];
    if (value === undefined) return [];
    return Array.isArray(value) && value.every(id => typeof id === "string") ? value as string[] : null;
  };
  const enabled = ids("enabled"), disabled = ids("disabled");
  if (!enabled || !disabled) return [];
  const entries = await readdir(plugins, { withFileTypes: true });
  const mounts: Array<{ virtual_path: string; host_path: string; mode: "read_only" }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (mounts.length >= 16 || !entry.isDirectory() || !entry.name.startsWith("market-")) continue;
    const id = entry.name.slice("market-".length);
    if (!MarketplacePluginIdSchema.safeParse(id).success || disabled.includes(id) || (enabled.length && !enabled.includes(id))) continue;
    const path = join(plugins, entry.name);
    const receipt = await readSmallJson(join(path, receiptFile));
    const raw = await readSmallJson(join(path, manifestFile));
    if (!receipt || !raw || receipt.id !== id || raw.id !== id || receipt.version !== raw.version) continue;
    let manifest;
    try { manifest = parsePluginManifest(raw); } catch { continue; }
    if (!manifest.marketplace || !id.startsWith(`${manifest.marketplace.publisher}.`) ||
        manifest.assets?.skillsDir !== "skills") continue;
    const skills = join(path, "skills");
    if (!(await optionalStat(skills))?.isDirectory()) continue;
    mounts.push({ virtual_path: `/agent/marketplace/${id}/skills`, host_path: skills, mode: "read_only" });
  }
  return mounts;
}

/** Read only enabled declarations installed and integrity-checked by the official installer. */
export async function marketplaceConnectors(dataDir: string) {
  const root = resolve(dataDir);
  const plugins = join(root, "plugins");
  if (!(await optionalStat(plugins))?.isDirectory()) return [];
  const prefsPath = join(root, "plugins.json");
  const prefs = await readSmallJson(prefsPath);
  if (!prefs && await optionalStat(prefsPath)) return [];
  const ids = (name: string) => {
    const value = prefs?.[name];
    return value === undefined ? [] : Array.isArray(value) && value.every(id => typeof id === "string") ? value as string[] : null;
  };
  const enabled = ids("enabled"), disabled = ids("disabled");
  if (!enabled || !disabled) return [];
  const found = [];
  for (const entry of await readdir(plugins, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("market-")) continue;
    const pluginId = entry.name.slice("market-".length);
    const id = hostConnectorForPlugin(pluginId);
    if (!id || disabled.includes(pluginId) || (enabled.length && !enabled.includes(pluginId))) continue;
    const dir = join(plugins, entry.name);
    const receipt = await readSmallJson(join(dir, receiptFile));
    if (receipt?.connectorSource !== officialV4.href || receipt.id !== pluginId) continue;
    const raw = await readSmallJson(join(dir, manifestFile));
    if (!raw || sha256(Buffer.from(JSON.stringify(raw))) !== receipt.manifestSha256) continue;
    const parsed = MarketplaceConnectorSchema.safeParse((raw.contributes as { connector?: unknown })?.connector);
    if (!parsed.success || raw.id !== pluginId || raw.version !== receipt.version) continue;
    found.push({ id, name: typeof raw.name === "string" ? raw.name : id, declaration: parsed.data,
      fingerprint: sha256(Buffer.from(JSON.stringify(parsed.data))) });
  }
  return found;
}

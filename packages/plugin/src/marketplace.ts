import { z } from "zod";

const slug = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
export function hostConnectorForPlugin(id: string, publisher = "duya-official"): string | undefined {
  if (publisher !== "duya-official" || !id.startsWith(publisher + ".")) return undefined;
  const result = slug.safeParse(id.slice(publisher.length + 1));
  return result.success ? result.data : undefined;
}

const httpsEndpoint = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    // The official publisher supplies public DNS endpoints, never loopback, IP literals or private ports.
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && !url.port &&
      /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/u.test(url.hostname) &&
      !/\.(?:localhost|local|internal|test|invalid)$/u.test(url.hostname);
  } catch { return false; }
});
const origin = httpsEndpoint.refine(value => {
  try { return new URL(value).origin === value; } catch { return false; }
});
const credentialField = z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/u);
const headers = z.record(z.string().regex(/^X-MCP-[A-Za-z0-9-]{1,60}$/u), credentialField).refine(
  value => Object.keys(value).length <= 12 && new Set(Object.keys(value).map(key => key.toLowerCase())).size === Object.keys(value).length);
export const MarketplaceConnectorSchema = z.strictObject({
  transport: z.literal("streamable-http"),
  url: httpsEndpoint,
  oauthOrigins: z.array(origin).max(8).default([]),
  auth: z.discriminatedUnion("registration", [
    z.strictObject({ registration: z.literal("auto") }),
    z.strictObject({ registration: z.literal("cimd") }),
    z.strictObject({ registration: z.literal("dcr") }),
    z.strictObject({ registration: z.literal("registered"), clientId: credentialField }),
    z.strictObject({ registration: z.literal("broker"), clientId: credentialField, tokenEndpoint: httpsEndpoint }),
  ]),
  scopes: z.array(credentialField).max(24).default([]),
  probe: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/u).optional(),
  headers: headers.optional(),
  readOnly: z.strictObject({
    // Provider-enforced read-only request mode, not a client authorization shortcut.
    headers: headers.refine(value => Object.keys(value).length > 0),
    writePolicyVersion: z.number().int().positive(),
  }).optional(),
  // For a provider without a server-side read-only endpoint, an official package may
  // declare known reads only (no writes via this fallback).
  readTools: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/u)).min(1).max(256).optional(),
  rotatingRefreshTokens: z.boolean().optional(),
}).refine(value => !(value.readOnly && value.readTools));
export type MarketplaceConnector = z.infer<typeof MarketplaceConnectorSchema>;
export const MarketplacePluginIdSchema = z.string().max(130).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/u);
export const MarketplaceVersionSchema = z.string().max(64).regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u);
/** Paths are normalized POSIX relative paths, with no escapes, URL characters or drive syntax. */
export const MarketplacePathSchema = z.string().max(240).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u)
  .refine(path => !path.split("/").some(part => part === "." || part === ".." || part.endsWith(".") ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const label = z.string().trim().min(1).max(120);
const description = z.string().trim().min(1).max(500);
export const MAX_MARKETPLACE_INDEX = 256 * 1024;
export const MAX_MARKETPLACE_FILE = 2 * 1024 * 1024;
export const MAX_MARKETPLACE_PACKAGE = 8 * 1024 * 1024;
export const MarketplaceMetadataSchema = z.strictObject({
  publisher: slug,
  kind: z.enum(["sandbox-view", "skill-pack", "connector"]),
});
export const MarketplaceContributionSchema = z.enum(["harness", "ui", "theme", "skill", "mcp", "provider"]);
const base = z.object({
  contributions: z.array(MarketplaceContributionSchema).max(6).refine(values => new Set(values).size === values.length).optional(),
  readme: z.string().trim().min(1).max(8000).optional(),
  id: MarketplacePluginIdSchema, version: MarketplaceVersionSchema, name: label,
  publisher: slug, description, category: slug.optional(),
});
const CatalogItem = z.discriminatedUnion("availability", [
  base.extend({ kind: MarketplaceMetadataSchema.shape.kind, availability: z.literal("installable"),
    artifact: z.strictObject({ path: MarketplacePathSchema, sha256: digest, bytes: z.number().int().positive().max(MAX_MARKETPLACE_INDEX) }),
  }).strict(),
  base.extend({ kind: z.literal("legacy"), availability: z.literal("migration-required"), reason: description }).strict(),
]);
export const MarketplaceCatalogSchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]), id: slug, name: label, plugins: z.array(CatalogItem).max(256),
}).superRefine((catalog, ctx) => {
  const ids = new Set<string>();
  for (const [index, plugin] of catalog.plugins.entries()) {
    if (plugin.publisher !== catalog.id || !plugin.id.startsWith(`${catalog.id}.`) || ids.has(plugin.id)) {
      ctx.addIssue({ code: "custom", path: ["plugins", index, "id"], message: "Plugin ID must be unique and owned by the catalog publisher" });
    }
    if (plugin.kind === "connector" && (catalog.schemaVersion < 2 || !hostConnectorForPlugin(plugin.id, plugin.publisher) ||
        plugin.contributions?.length !== 1 || plugin.contributions[0] !== "mcp")) {
      ctx.addIssue({ code: "custom", path: ["plugins", index], message: "Unsupported host-owned connector" });
    }
    ids.add(plugin.id);
  }
});
export const MarketplaceArtifactSchema = z.strictObject({
  schemaVersion: z.literal(1),
  manifest: z.unknown(),
  files: z.array(z.strictObject({
    path: MarketplacePathSchema, source: MarketplacePathSchema, sha256: digest,
    bytes: z.number().int().nonnegative().max(MAX_MARKETPLACE_FILE),
  })).max(512),
}).superRefine((artifact, ctx) => {
  let bytes = 0;
  const paths = new Set<string>();
  for (const [index, file] of artifact.files.entries()) {
    bytes += file.bytes;
    const path = file.path.toLowerCase();
    if (paths.has(path) || path === "duya-plugin.json" || path === ".duya-marketplace.json") {
      ctx.addIssue({ code: "custom", path: ["files", index, "path"], message: "Duplicate or reserved path" });
    }
    paths.add(path);
  }
  if (bytes > MAX_MARKETPLACE_PACKAGE) ctx.addIssue({ code: "custom", path: ["files"], message: "Plug-in exceeds the package size limit" });
  for (const path of paths) {
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      if (paths.has(parts.join("/"))) {
        ctx.addIssue({ code: "custom", path: ["files"], message: "File path is also a directory" });
        break;
      }
    }
  }
});
export type MarketplaceCatalog = z.infer<typeof MarketplaceCatalogSchema>;
export type MarketplaceArtifact = z.infer<typeof MarketplaceArtifactSchema>;
export type MarketplaceListing = Omit<MarketplaceCatalog["plugins"][number], "artifact" | "reason"> & {
  reason?: string;
  installedVersion?: string;
  canUpdateConnector?: boolean;
};
export type MarketplaceSkill = { key: string; name: string; description: string };
export type MarketplaceSkillPage = { items: MarketplaceSkill[]; total: number };
export interface MarketplaceSkillsPort {
  listSkills(id: string, version: string, offset?: number): Promise<MarketplaceSkillPage>;
  readSkill(id: string, version: string, skill: string): Promise<string>;
}
export interface MarketplacePort extends Partial<MarketplaceSkillsPort> {
  list(): Promise<MarketplaceListing[]>;
  install(id: string, version: string): Promise<void>;
}

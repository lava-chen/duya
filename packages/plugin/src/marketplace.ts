import { z } from "zod";

export const hostConnectorNames = ["github", "clickup"] as const;
export type HostConnectorName = typeof hostConnectorNames[number];
export function hostConnectorForPlugin(id: string, publisher = "duya-official"): HostConnectorName | undefined {
  if (publisher !== "duya-official") return undefined;
  return hostConnectorNames.find(name => id === `duya-official.${name}`);
}

const slug = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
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
  schemaVersion: z.union([z.literal(1), z.literal(2)]), id: slug, name: label, plugins: z.array(CatalogItem).max(256),
}).superRefine((catalog, ctx) => {
  const ids = new Set<string>();
  for (const [index, plugin] of catalog.plugins.entries()) {
    if (plugin.publisher !== catalog.id || !plugin.id.startsWith(`${catalog.id}.`) || ids.has(plugin.id)) {
      ctx.addIssue({ code: "custom", path: ["plugins", index, "id"], message: "Plugin ID must be unique and owned by the catalog publisher" });
    }
    if (plugin.kind === "connector" && (catalog.schemaVersion !== 2 || !hostConnectorForPlugin(plugin.id, plugin.publisher) ||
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

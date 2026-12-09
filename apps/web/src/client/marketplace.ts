import { MarketplaceCatalogSchema, type MarketplacePort, type MarketplaceSkill, type MarketplaceSkillPage } from "@duya/plugin";
import { MARKETPLACE_CATALOG_PATH, MARKETPLACE_SKILLS_PATH } from "../catalog-path";

async function loadSkills(id: string, version: string, options: { skill?: string; offset?: number } = {}): Promise<unknown> {
  const params = new URLSearchParams({ id, version, ...(options.skill !== undefined ? { skill: options.skill } : {}),
    ...(options.offset !== undefined ? { offset: String(options.offset) } : {}) });
  const response = await fetch(`${MARKETPLACE_SKILLS_PATH}?${params}`, {
    credentials: "omit", mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error("The Marketplace skill preview could not be loaded.");
  return response.json();
}

export const webMarketplace: MarketplacePort = {
  async listSkills(id, version, offset) {
    const value = await loadSkills(id, version, offset === undefined ? {} : { offset }) as Partial<MarketplaceSkillPage> | null;
    if (!value || !Number.isSafeInteger(value.total) || !Array.isArray(value.items) ||
        !value.items.every((item: MarketplaceSkill) => item && typeof item.key === "string" &&
          typeof item.name === "string" && typeof item.description === "string")) throw new Error("Invalid Marketplace skill list.");
    return { items: value.items, total: value.total! };
  },
  async readSkill(id, version, skill) {
    const value = await loadSkills(id, version, { skill });
    if (typeof value !== "string") throw new Error("Invalid Marketplace skill preview.");
    return value;
  },
  async list() {
    const response = await fetch(MARKETPLACE_CATALOG_PATH, {
      credentials: "omit", mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error("The Web marketplace catalog could not be loaded.");
    const catalog = MarketplaceCatalogSchema.parse(await response.json());
    return catalog.plugins.map(entry => {
      const { id, version, name, description, publisher, category, kind, availability, contributions, readme } = entry;
      return { id, version, name, description, publisher, category, kind, availability, contributions, readme,
        ...(entry.availability === "migration-required" ? { reason: entry.reason } : {}) };
    });
  },
  async install() {
    throw new Error("Marketplace installation is not available in Duya Web.");
  },
};

import { MarketplaceCatalogSchema, type MarketplacePort } from "@duya/plugin";
import { MARKETPLACE_CATALOG_PATH } from "../catalog-path";

export const webMarketplace: MarketplacePort = {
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

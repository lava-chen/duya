import type { MarketplaceListing } from "@duya/plugin";

/** Remote catalog data must never be interpreted as terminal control sequences. */
export function marketplaceText(value: string, trim = true): string {
  const safe = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ");
  return trim ? safe.trim() : safe;
}

export function marketplaceMatches(item: MarketplaceListing, query: string): boolean {
  const text = [item.id, item.name, item.description, item.publisher, item.category, item.kind]
    .filter(value => typeof value === "string").join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}

export function marketplaceInstallable(item: MarketplaceListing): boolean {
  return item.availability === "installable" && item.kind !== "legacy" && !item.installedVersion;
}

export function marketplaceStatus(item: MarketplaceListing): string {
  if (item.availability !== "installable" || item.kind === "legacy") return "migration required";
  if (item.installedVersion === item.version) return "installed";
  return item.installedVersion ? `installed ${marketplaceText(item.installedVersion)}` : "available";
}

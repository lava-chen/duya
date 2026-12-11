import type { HostCatalogModel, HostConfigPort, HostModels } from "./types";

export type CatalogModelRoute = Pick<HostCatalogModel, "providerId" | "accountId" | "modelId" | "baseUrl">;
export type CatalogModelOption = {
  id: string;
  route: CatalogModelRoute;
  name: string;
  accountLabel: string;
  profileIds: string[];
  spec?: HostCatalogModel;
};

export function modelRouteKey({ providerId, accountId, modelId, baseUrl }: CatalogModelRoute): string {
  return JSON.stringify([providerId, accountId ?? null, modelId, baseUrl ?? null]);
}

/** Profiles identify existing bindings, not an additional source of model choices. */
export function catalogModelOptions(models: HostModels, canActivate: boolean): CatalogModelOption[] {
  const options = new Map<string, CatalogModelOption>();
  const disabled = new Set(models.disabledModels);
  const profiles = new Map<string, string[]>();
  for (const profile of models.profiles) {
    const key = modelRouteKey(profile);
    const ids = profiles.get(key) ?? [];
    ids.push(profile.id);
    profiles.set(key, ids);
  }
  const add = (route: CatalogModelRoute, accountLabel: string, spec?: HostCatalogModel) => {
    const id = modelRouteKey(route);
    const profileIds = profiles.get(id) ?? [];
    if (options.has(id) || disabled.has(id) || spec?.enabled === false || spec?.supportsTools === false ||
        (!canActivate && !profileIds.length)) return;
    options.set(id, { id, route, name: spec?.displayName ?? route.modelId, accountLabel, profileIds, spec });
  };
  if (models.catalog !== undefined) {
    for (const spec of models.catalog) {
      for (const account of models.accounts) {
        if (account.providerId !== spec.providerId || (spec.accountId && spec.accountId !== account.accountId)) continue;
        add({ providerId: spec.providerId, accountId: account.accountId, modelId: spec.modelId,
          baseUrl: spec.baseUrl ?? undefined }, account.label, spec);
      }
    }
  } else {
    // Older hosts can expose existing routes without a catalog.
    for (const { providerId, accountId, modelId, baseUrl } of models.profiles) {
      const account = models.accounts.find(row => row.providerId === providerId && row.accountId === accountId);
      if (!accountId || account) add({ providerId, accountId, modelId, baseUrl: baseUrl ?? undefined }, account?.label ?? providerId);
    }
  }
  return [...options.values()];
}

export async function activateCatalogModel(config: HostConfigPort, option: CatalogModelOption, preferred?: string) {
  const existing = preferred && option.profileIds.includes(preferred) ? preferred : undefined;
  const { providerId, accountId, modelId, baseUrl } = option.route;
  if (!accountId || !config.activateModel) {
    const id = existing ?? option.profileIds[0];
    if (!id) throw new Error("Model activation unavailable.");
    return { id };
  }
  let id = existing === "default" ? undefined : existing;
  if (!id) {
    const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(option.id));
    id = "catalog-" + Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  const models = await config.activateModel({ id, providerId, accountId, modelId, baseUrl });
  if (!models.profiles.some(profile => profile.id === id && modelRouteKey(profile) === option.id) ||
      !catalogModelOptions(models, true).some(candidate => candidate.id === option.id)) {
    throw new Error("The selected model route is no longer available.");
  }
  return { id, models };
}

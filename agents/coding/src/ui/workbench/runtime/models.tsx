import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HostContext, HostModels } from "@duya/ui";

/** A selectable model profile, already narrowed to the ones the host can actually route. */
export interface ModelOption {
  readonly id: string;
  readonly name: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly accountId: string;
  readonly baseUrl?: string;
  readonly accountLabel: string;
}

export interface ModelCatalog {
  /** False when the host exposes no configuration port (e.g. a bare test harness). */
  readonly available: boolean;
  readonly loading: boolean;
  readonly error: string;
  readonly options: readonly ModelOption[];
  readonly selectedId: string | null;
  readonly selectedName: string | null;
  readonly readOnly: boolean;
  select(id: string): Promise<void>;
}

const EMPTY: ModelCatalog = {
  available: false, loading: false, error: "", options: [], selectedId: null, selectedName: null, readOnly: false, select: async () => {},
};

const ModelCatalogContext = createContext<ModelCatalog>(EMPTY);

export function useModelCatalog(): ModelCatalog {
  return useContext(ModelCatalogContext);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Coding agent resolves `/models/<profile>` per call and defaults to `default`,
 * so picking a model here rewrites the `default` profile through the host. No turn
 * ever carries a model of its own, which keeps the picker honest about what it changes.
 */
export function ModelCatalogProvider({ host, children }: { host: HostContext; children: ReactNode }) {
  const config = host.config;
  const saving = useRef(false);
  const [models, setModels] = useState<HostModels>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(Boolean(config));

  useEffect(() => {
    if (!config) return;
    let live = true;
    setLoading(true);
    void config.models().then(
      result => { if (live) { setModels(result); setError(""); setLoading(false); } },
      cause => { if (live) { setError(message(cause)); setLoading(false); } },
    );
    return () => { live = false; };
  }, [config]);

  const options = useMemo<readonly ModelOption[]>(() => {
    if (!models) return [];
    const matches = (option: ModelOption, route: Pick<ModelOption, "providerId" | "accountId" | "modelId" | "baseUrl">) =>
      option.providerId === route.providerId && option.accountId === route.accountId
      && option.modelId === route.modelId && option.baseUrl === route.baseUrl;
    const accounts = new Map(models.accounts.map(account => [account.accountId, account]));
    const catalog = models.catalog ?? [];
    const list: ModelOption[] = [];
    const add = (route: ModelOption) => {
      if (!list.some(option => matches(option, route))) {
        // Saving a catalog-only entry must not replace the focused menu row.
        list.push({ ...route, id: JSON.stringify([route.providerId, route.accountId, route.modelId, route.baseUrl]) });
      }
    };
    // Prefer named profiles over a duplicate of the current default.
    for (const profile of [...models.profiles.filter(p => p.id !== "default"), ...models.profiles.filter(p => p.id === "default")]) {
      const account = profile.accountId && accounts.get(profile.accountId);
      if (!account || profile.legacy || account.providerId !== profile.providerId) continue;
      const spec = catalog.find(item => item.providerId === profile.providerId && item.modelId === profile.modelId);
      add({ ...profile, accountId: account.accountId, accountLabel: account.label, baseUrl: profile.baseUrl ?? undefined,
        name: spec?.displayName ?? profile.modelId });
    }
    // Account-only installs have a runnable inferred default but often no models.json.
    // Offer the existing provider-specific catalog without making a provider call or exposing credentials.
    for (const account of models.accounts) {
      for (const spec of catalog) {
        if (spec.providerId !== account.providerId || !spec.supportsTools) continue;
        add({ id: spec.modelId, name: spec.displayName ?? spec.modelId,
          providerId: spec.providerId, modelId: spec.modelId, accountId: account.accountId, accountLabel: account.label });
      }
    }
    return list;
  }, [models]);

  const fallback = models?.profiles.find(profile => profile.id === "default");
  const selected = options.find(option => option.providerId === fallback?.providerId
    && option.accountId === fallback?.accountId && option.modelId === fallback?.modelId
    && option.baseUrl === (fallback?.baseUrl ?? undefined));
  const readOnly = Boolean(fallback?.legacy);
  const select = useCallback(async (id: string) => {
    const option = options.find(candidate => candidate.id === id);
    if (!config || !option || readOnly || loading || saving.current || id === selected?.id) return;
    saving.current = true;
    setLoading(true);
    setError("");
    try {
      setModels(await config.saveModel({
        id: "default",
        providerId: option.providerId,
        modelId: option.modelId,
        accountId: option.accountId,
        baseUrl: option.baseUrl,
      }));
    } catch (cause) {
      setError(message(cause));
    } finally {
      saving.current = false;
      setLoading(false);
    }
  }, [config, options, selected?.id, loading, readOnly]);

  const value: ModelCatalog = {
    available: Boolean(config),
    loading,
    error,
    options,
    readOnly,
    selectedId: selected?.id ?? null,
    selectedName: selected?.name ?? fallback?.modelId ?? null,
    select,
  };

  return <ModelCatalogContext.Provider value={value}>{children}</ModelCatalogContext.Provider>;
}

import React, { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HostCatalogModel, HostConfigPort, HostContext, HostModelInput, HostModels } from "@duya/ui";

const STORAGE = "duya.coding.recent-model.v1";
const ALL_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = "default" | typeof ALL_EFFORTS[number];
type ModelRoute = Omit<HostModelInput, "id">;
type CatalogEntry = HostCatalogModel & {
  accountId?: string; baseUrl?: string; enabled?: boolean; reasoningEfforts?: readonly string[]; supportsThinking?: boolean;
};
type CatalogResponse = HostModels & { disabledModels?: readonly string[] };
type Activator = HostConfigPort & { activateModel?(input: HostModelInput): Promise<HostModels> };

export interface ModelOption extends ModelRoute {
  readonly id: string;
  readonly name: string;
  readonly accountLabel: string;
  readonly levels: readonly ThinkingLevel[];
  readonly contextWindow?: number;
}

type RecentSelection = ModelRoute & { effort: ThinkingLevel };
export type NewSessionModel = { profileId: string; effort: ThinkingLevel };

export function modelOptionKey(route: ModelRoute): string {
  return JSON.stringify([route.providerId, route.accountId, route.modelId, route.baseUrl ?? null]);
}

function validEffort(level: unknown): level is ThinkingLevel {
  return level === "default" || ALL_EFFORTS.some(value => value === level);
}

export function readRecentSelection(storage?: Pick<Storage, "getItem">): RecentSelection | undefined {
  try {
    const item = JSON.parse((storage ?? globalThis.localStorage)?.getItem(STORAGE) ?? "null") as Partial<RecentSelection> | null;
    if (!item || !validEffort(item.effort) || ![item.providerId, item.accountId, item.modelId]
      .every(value => typeof value === "string" && value.length > 0 && value.length < 512)
      || (item.baseUrl !== undefined && typeof item.baseUrl !== "string")) return;
    return item as RecentSelection;
  } catch { return; }
}

function persistRecent(option: ModelOption, effort: ThinkingLevel): RecentSelection {
  const { providerId, accountId, modelId, baseUrl } = option;
  const item = { providerId, accountId, modelId, baseUrl, effort };
  try { globalThis.localStorage?.setItem(STORAGE, JSON.stringify(item)); } catch { /* private mode or quota */ }
  return item;
}

export function buildModelOptions(models: CatalogResponse): ModelOption[] {
  const accounts = new Map(models.accounts.map(account => [account.accountId, account]));
  const catalog: readonly CatalogEntry[] = models.catalog ?? [];
  const disabled = new Set(models.disabledModels ?? []);
  const list = new Map<string, ModelOption>();
  const add = (route: ModelRoute, accountLabel: string, entry?: CatalogEntry) => {
    const id = modelOptionKey(route);
    if (list.has(id) || disabled.has(id) || entry?.enabled === false || entry?.supportsTools === false) return;
    const levels: ThinkingLevel[] = ["default"];
    if (entry?.supportsThinking !== false) {
      for (const effort of ALL_EFFORTS) {
        if (entry?.reasoningEfforts?.includes(effort) || (!entry?.reasoningEfforts && entry?.supportsThinking === true)) levels.push(effort);
      }
    }
    const contextWindow = entry?.contextWindow;
    list.set(id, { ...route, id, name: entry?.displayName ?? route.modelId, accountLabel, levels,
      ...(contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}) });
  };
  for (const profile of models.profiles) {
    const account = profile.accountId && accounts.get(profile.accountId);
    if (!account || profile.legacy || account.providerId !== profile.providerId) continue;
    const baseUrl = profile.baseUrl ?? undefined;
    const entry = catalog.find(item => item.providerId === profile.providerId && item.modelId === profile.modelId
      && (!item.accountId || item.accountId === account.accountId)
      && (item.baseUrl ?? undefined) === baseUrl);
    add({ providerId: profile.providerId, accountId: account.accountId, modelId: profile.modelId, baseUrl }, account.label, entry);
  }
  for (const account of models.accounts) {
    for (const entry of catalog) {
      if (entry.providerId !== account.providerId || (entry.accountId && entry.accountId !== account.accountId)) continue;
      add({ providerId: account.providerId, accountId: account.accountId, modelId: entry.modelId, baseUrl: entry.baseUrl }, account.label, entry);
    }
  }
  return [...list.values()];
}

async function routeId(option: ModelOption): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(modelOptionKey(option)));
  return "catalog-" + Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export interface ModelCatalog {
  readonly available: boolean;
  readonly canActivate: boolean;
  readonly loading: boolean;
  readonly error: string;
  readonly options: readonly ModelOption[];
  readonly recent?: RecentSelection;
  readonly recentOption?: ModelOption;
  readonly recentEffort: ThinkingLevel;
  refresh(): void;
  remember(option: ModelOption, effort: ThinkingLevel): void;
  optionForProfile(profileId: string): ModelOption | undefined;
  activate(option: ModelOption): Promise<string>;
}

const EMPTY: ModelCatalog = {
  available: false, canActivate: false, loading: false, error: "", options: [], recentEffort: "default",
  refresh() {}, remember() {}, optionForProfile: () => undefined, activate: async () => { throw new Error("Model routing is unavailable"); },
};
const ModelCatalogContext = createContext<ModelCatalog>(EMPTY);
export const useModelCatalog = () => useContext(ModelCatalogContext);

export function ModelCatalogProvider({ host, children }: { host: HostContext; children: ReactNode }) {
  const config: Activator | undefined = host.config;
  const [models, setModels] = useState<HostModels>();
  const current = useRef<HostModels>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(Boolean(config));
  const [revision, setRevision] = useState(0);
  const [recent, setRecent] = useState(() => readRecentSelection());

  useEffect(() => {
    if (!config) return;
    let live = true;
    setLoading(true);
    void config.models().then(
      result => { if (live) { current.current = result; setModels(result); setError(""); setLoading(false); } },
      cause => { if (live) { setError(cause instanceof Error ? cause.message : String(cause)); setLoading(false); } },
    );
    return () => { live = false; };
  }, [config, revision]);

  const options = useMemo(() => models ? buildModelOptions(models) : [], [models]);
  const recentOption = recent && options.find(option => option.id === modelOptionKey(recent));
  const value: ModelCatalog = {
    available: Boolean(config), canActivate: Boolean(config?.activateModel), loading, error, options, recent, recentOption,
    recentEffort: recentOption && recent && recentOption.levels.includes(recent.effort) ? recent.effort : "default",
    refresh() { setRevision(value => value + 1); },
    remember(option, effort) { setRecent(persistRecent(option, effort)); },
    optionForProfile(profileId) {
      const profile = current.current?.profiles.find(profile => profile.id === profileId);
      return profile?.accountId ? options.find(option => option.id === modelOptionKey({
        providerId: profile.providerId, accountId: profile.accountId!, modelId: profile.modelId, baseUrl: profile.baseUrl,
      })) : undefined;
    },
    async activate(option) {
      const activate = config?.activateModel;
      if (!activate || !options.some(candidate => candidate.id === option.id)) throw new Error("This account or model is not available. Refresh the model picker.");
      const id = await routeId(option);
      const result = await activate({ id, providerId: option.providerId, accountId: option.accountId, modelId: option.modelId, baseUrl: option.baseUrl });
      const profile = result.profiles.find(profile => profile.id === id);
      if (profile?.accountId !== option.accountId || profile.providerId !== option.providerId ||
          profile.modelId !== option.modelId || (profile.baseUrl ?? undefined) !== option.baseUrl) {
        throw new Error("The selected model route was not confirmed. No message was sent.");
      }
      const freshOptions = buildModelOptions(result);
      current.current = result;
      setModels(result);
      if (!freshOptions.some(candidate => candidate.id === option.id)) throw new Error("The selected model is no longer available.");
      return id;
    },
  };
  return <ModelCatalogContext.Provider value={value}>{children}</ModelCatalogContext.Provider>;
}

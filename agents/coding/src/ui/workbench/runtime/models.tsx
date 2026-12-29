import React, { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { activateCatalogModel, catalogModelOptions, modelRouteKey } from "@duya/ui";
import type { HostConfigPort, HostContext, HostModelInput, HostModels } from "@duya/ui";

const STORAGE = "duya.coding.recent-model.v1";
const ALL_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = "default" | typeof ALL_EFFORTS[number];
type ModelRoute = Omit<HostModelInput, "id">;
export interface ModelOption extends ModelRoute {
  readonly id: string;
  readonly name: string;
  readonly accountLabel: string;
  readonly levels: readonly ThinkingLevel[];
  readonly contextWindow?: number;
}

type RecentSelection = ModelRoute & { effort: ThinkingLevel };
export type NewSessionModel = { profileId: string; effort: ThinkingLevel };

export const modelOptionKey = modelRouteKey;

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

export function buildModelOptions(models: HostModels, canActivate = true): ModelOption[] {
  return catalogModelOptions(models, canActivate).flatMap(({ id, route, name, accountLabel, spec }) => {
    if (!route.accountId) return [];
    const levels: ThinkingLevel[] = ["default"];
    if (spec?.supportsThinking !== false) {
      for (const effort of ALL_EFFORTS) {
        if (spec?.reasoningEfforts?.includes(effort) || (!spec?.reasoningEfforts && spec?.supportsThinking === true)) levels.push(effort);
      }
    }
    const contextWindow = spec?.contextWindow;
    return [{ ...route, accountId: route.accountId, id, name, accountLabel, levels,
      ...(contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}) }];
  });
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
  activate(option: ModelOption, expectedProfile?: string): Promise<string>;
}

const EMPTY: ModelCatalog = {
  available: false, canActivate: false, loading: false, error: "", options: [], recentEffort: "default",
  refresh() {}, remember() {}, optionForProfile: () => undefined, activate: async () => { throw new Error("Model routing is unavailable"); },
};
const ModelCatalogContext = createContext<ModelCatalog>(EMPTY);
export const useModelCatalog = () => useContext(ModelCatalogContext);

// Keyed by config instance so remounts stay instant without leaking across unrelated hosts/tests.
const lastModelsByConfig = new WeakMap<HostConfigPort, HostModels>();

export function ModelCatalogProvider({ host, children }: { host: HostContext; children: ReactNode }) {
  const config = host.config;
  const [models, setModels] = useState<HostModels | undefined>(() =>
    config?.peekModels?.() ?? (config ? lastModelsByConfig.get(config) : undefined),
  );
  const current = useRef<HostModels | undefined>(models);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(() => Boolean(config && !models));
  const [revision, setRevision] = useState(0);
  const [recent, setRecent] = useState(() => readRecentSelection());

  useEffect(() => {
    if (!config) return;
    let live = true;
    if (!current.current) setLoading(true);
    void config.models(revision > 0).then(
      result => {
        if (!live) return;
        lastModelsByConfig.set(config, result);
        current.current = result;
        setModels(result);
        setError("");
        setLoading(false);
      },
      cause => { if (live) { setError(cause instanceof Error ? cause.message : String(cause)); setLoading(false); } },
    );
    return () => { live = false; };
  }, [config, revision]);

  const options = useMemo(() => models ? buildModelOptions(models, Boolean(config?.activateModel)) : [], [models, config]);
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
    async activate(option, expectedProfile) {
      const candidate = current.current && catalogModelOptions(current.current, true).find(row => row.id === option.id);
      if (!config?.activateModel || !candidate) throw new Error("This account or model is not available. Refresh the model picker.");
      if (expectedProfile && !candidate.profileIds.includes(expectedProfile)) {
        throw new Error("The session’s selected model profile is no longer available.");
      }
      const { id, models: result } = await activateCatalogModel(config, candidate, expectedProfile);
      if (expectedProfile && id !== expectedProfile) throw new Error("The selected model binding changed unexpectedly.");
      if (result) {
        lastModelsByConfig.set(config, result);
        current.current = result;
        setModels(result);
      }
      return id;
    },
  };
  return <ModelCatalogContext.Provider value={value}>{children}</ModelCatalogContext.Provider>;
}

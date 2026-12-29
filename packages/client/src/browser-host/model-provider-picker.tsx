import React, { useState } from "react";
import { PluginHubGroup, PluginHubItem, PluginHubSearch } from "@duya/ui/shell";
import type { Models } from "./configuration";
import { ModelProviderIcon } from "./model-provider-icons";

type Provider = { id: string; ready: boolean; accountCount: number; modelCount: number };
type Scope = "all" | "ready" | "catalog";

export function modelProviders(accounts: Models["accounts"], catalog: NonNullable<Models["catalog"]>, apiKeyProviders: readonly string[] = []): Provider[] {
  const providers = new Map<string, Provider>();
  const ensure = (id: string) => {
    const provider = providers.get(id) ?? { id, ready: false, accountCount: 0, modelCount: 0 };
    providers.set(id, provider);
    return provider;
  };
  for (const account of accounts) {
    const provider = ensure(account.providerId);
    provider.ready = true;
    provider.accountCount++;
  }
  for (const model of catalog) ensure(model.providerId).modelCount++;
  for (const id of apiKeyProviders) ensure(id);
  return [...providers.values()].sort((a, b) => Number(b.ready) - Number(a.ready) || a.id.localeCompare(b.id));
}

const dict: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", "openai-codex": "OpenAI Codex", "github-copilot": "GitHub Copilot", deepseek: "DeepSeek", openrouter: "OpenRouter", xai: "xAI", minimax: "MiniMax" };
export function providerName(id: string) {
  return (Object.hasOwn(dict, id) ? dict[id] : undefined) ?? id.split("-").map(word => word ? word[0].toUpperCase() + word.slice(1) : "").join(" ");
}

export function ProviderPicker({ providers, catalog, zh, onSelect, onCustom }: {
  providers: readonly Provider[]; catalog: NonNullable<Models["catalog"]>; zh: boolean; onSelect(id: string): void; onCustom?: () => void;
}) {
  const [scope, setScope] = useState<Scope>("all");
  const [search, setSearch] = useState("");
  const t = (en: string, cn: string) => zh ? cn : en;
  const searchLabel = t("Search providers and models", "搜索提供商和模型");
  const matches = (provider: Provider) => {
    const query = search.trim().toLowerCase();
    return !query || provider.id.includes(query) || providerName(provider.id).toLowerCase().includes(query)
      || catalog.some(model => model.providerId === provider.id && (model.modelId.toLowerCase().includes(query)
        || model.displayName?.toLowerCase().includes(query)));
  };
  const customTitle = t("Custom configuration", "自定义配置");
  const customDescription = t("Use an OpenAI-compatible endpoint and API key", "填写兼容 OpenAI 的地址和 API Key");
  const customMatches = Boolean(onCustom) && (!search.trim()
    || `${customTitle} ${customDescription} custom 自定义`.toLowerCase().includes(search.trim().toLowerCase()));
  const showCustom = customMatches && scope === "all";
  const matched = providers.filter(matches);
  const scopes = [
    ["all", t("All providers", "全部"), matched],
    ["ready", t("Configured", "已配置"), matched.filter(provider => provider.ready)],
    ["catalog", t("Catalog only", "未配置"), matched.filter(provider => !provider.ready)],
  ] as const;
  const results = scopes.find(([key]) => key === scope)?.[2] ?? [];
  return <div className="duya-model-picker">
    <PluginHubSearch label={searchLabel} value={search} onChange={setSearch} dialogFocus />
    <div className="duya-hub-filter-group" role="group" aria-label={t("Provider categories", "提供商分类")}>
      {scopes.map(([key, label]) => <button type="button" className="duya-hub-chip" key={key}
        aria-pressed={scope === key} onClick={() => setScope(key)}>{label}</button>)}
    </div>
    {(results.length > 0 || !showCustom) && <div className="duya-model-picker-results">
      {results.length > 0 && <PluginHubGroup title={t("Providers", "提供商")} count={results.length}>
        {results.map(provider => {
          const title = providerName(provider.id);
          const description = (provider.ready ? t(`${provider.accountCount} ${provider.accountCount === 1 ? "account" : "accounts"}`, `${provider.accountCount} 个账户`) : t("No connected account", "未连接账户"))
            + (provider.modelCount > 0 ? ` · ${t(`${provider.modelCount} ${provider.modelCount === 1 ? "model" : "models"}`, `${provider.modelCount} 个模型`)}` : "");
          return <PluginHubItem key={provider.id} title={title} description={description} label={`${title} ${description}`}
            mark={<ModelProviderIcon providerId={provider.id} />} onDetails={() => onSelect(provider.id)} />;
        })}
      </PluginHubGroup>}
      {!results.length && !showCustom && <p className="duya-settings-description" role="status">{t("No matching providers.", "没有匹配的提供商。")}</p>}
    </div>}
    {showCustom && onCustom && <div className="duya-hub-list duya-model-picker-custom">
      <PluginHubItem title={customTitle} description={customDescription} label={customTitle}
        mark={<ModelProviderIcon />} onDetails={onCustom} />
    </div>}
  </div>;
}

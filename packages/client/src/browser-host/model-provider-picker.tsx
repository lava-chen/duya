import React, { useState } from "react";
import { Button, Icon, Input } from "@duya/ui/primitives";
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
  return <div className="duya-model-browser">
    <div className="duya-model-browser-search">
      <Icon name="search" />
      <Input type="search" data-duya-dialog-focus aria-label={searchLabel} placeholder={searchLabel} value={search} onChange={event => setSearch(event.target.value)} />
    </div>
    <div className="duya-model-browser-body">
      <nav className="duya-model-browser-nav" aria-label={t("Provider categories", "提供商分类")}>
        {scopes.map(([key, label, list]) => <Button key={key} aria-pressed={scope === key} onClick={() => setScope(key)}>
          <span>{label}</span><small aria-hidden="true">{list.length + (key === "all" && customMatches ? 1 : 0)}</small>
        </Button>)}
      </nav>
      <div className="duya-model-browser-results">
        {showCustom && <Button className="duya-model-provider-card" onClick={onCustom}>
          <ModelProviderIcon />
          <span className="duya-model-provider-meta"><strong>{customTitle}</strong><small>{customDescription}</small></span>
        </Button>}
        {results.length ? results.map(provider => <Button key={provider.id} className="duya-model-provider-card" onClick={() => onSelect(provider.id)}>
          <ModelProviderIcon providerId={provider.id} />
          <span className="duya-model-provider-meta"><strong>{providerName(provider.id)}</strong><small>
            {provider.ready ? t(`${provider.accountCount} account(s)`, `${provider.accountCount} 个账户`) : t("No connected account", "未连接账户")}
            {provider.modelCount > 0 && ` · ${t(`${provider.modelCount} model(s)`, `${provider.modelCount} 个模型`)}`}
          </small></span>
        </Button>) : !showCustom && <p role="status">{t("No matching providers.", "没有匹配的提供商。")}</p>}
      </div>
    </div>
  </div>;
}

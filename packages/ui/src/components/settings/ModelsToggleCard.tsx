"use client";

import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BUILTIN_CATALOG } from "@duya/ai";
import {
  ArrowClockwiseIcon,
  MagnifyingGlassIcon,
  PlusIcon,
} from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { useTranslation } from "@/hooks/useTranslation";
import {
  syncProviderModelsIPC,
  updateProviderIPC,
} from "@/lib/ipc-client";
import { providersQueryKey } from "@/lib/providers/hooks/queryKeys";
import type { RendererLlmProviderDTO } from "@/lib/providers/ipc-types";
import { cn } from "@/lib/utils";

interface ModelEntryRow {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  displayName: string;
  enabled: boolean;
}

function parseProviderOptions(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function catalogModelsForProvider(provider: RendererLlmProviderDTO): Array<{ id: string; name: string }> {
  const byId = BUILTIN_CATALOG.get(provider.id);
  const byUrl =
    byId ??
    BUILTIN_CATALOG.list().find(
      (entry) =>
        entry.baseUrl &&
        provider.baseUrl &&
        provider.baseUrl.toLowerCase().startsWith(entry.baseUrl.toLowerCase()),
    );
  return (byUrl?.defaultModels ?? []).map((m) => ({
    id: m.modelId,
    name: m.displayName || m.modelId,
  }));
}

export function ModelsToggleCard({ providers }: { providers: RendererLlmProviderDTO[] }) {
  const { locale } = useTranslation();
  const isZh = locale !== "en";
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const rows = useMemo<ModelEntryRow[]>(() => {
    const out: ModelEntryRow[] = [];
    for (const provider of providers) {
      const opts = parseProviderOptions(provider.options);
      const enabledList = Array.isArray(opts.enabled_models)
        ? opts.enabled_models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [];
      const enabledSet = new Set(enabledList);
      const catalogList = catalogModelsForProvider(provider);
      const displayById = new Map(catalogList.map((m) => [m.id, m.name]));

      const allIds = [...new Set([...enabledList, ...catalogList.map((m) => m.id)])];
      for (const modelId of allIds) {
        out.push({
          key: `${provider.id}::${modelId}`,
          providerId: provider.id,
          providerName: provider.name,
          modelId,
          displayName: displayById.get(modelId) ?? modelId,
          enabled: enabledSet.has(modelId),
        });
      }
    }
    return out;
  }, [providers]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(
      (row) =>
        row.modelId.toLowerCase().includes(needle) ||
        row.displayName.toLowerCase().includes(needle) ||
        row.providerName.toLowerCase().includes(needle),
    );
  }, [rows, query]);

  const trimmedQuery = query.trim();
  const exactExists =
    trimmedQuery.length > 0 &&
    rows.some((r) => r.modelId.toLowerCase() === trimmedQuery.toLowerCase());
  const targetProviderForAdd = providers[0] ?? null;

  const updateProviderModels = async (
    provider: RendererLlmProviderDTO,
    nextEnabled: string[],
  ) => {
    const opts = parseProviderOptions(provider.options);
    const nextOptions: Record<string, unknown> = {
      ...opts,
      enabled_models: nextEnabled,
      defaultModel:
        typeof opts.defaultModel === "string" && nextEnabled.includes(opts.defaultModel)
          ? opts.defaultModel
          : nextEnabled[0] ?? "",
    };
    await updateProviderIPC(provider.id, {
      options: nextOptions,
    });
    await queryClient.invalidateQueries({ queryKey: providersQueryKey() });
  };

  const handleToggle = async (row: ModelEntryRow) => {
    const provider = providers.find((p) => p.id === row.providerId);
    if (!provider) return;
    setBusyKey(row.key);
    try {
      const opts = parseProviderOptions(provider.options);
      const current = Array.isArray(opts.enabled_models)
        ? opts.enabled_models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [];
      const next = row.enabled
        ? current.filter((id) => id !== row.modelId)
        : [...new Set([...current, row.modelId])];
      await updateProviderModels(provider, next);
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddCustomModel = async () => {
    if (!trimmedQuery || !targetProviderForAdd) return;
    setBusyKey(`add::${trimmedQuery}`);
    try {
      const opts = parseProviderOptions(targetProviderForAdd.options);
      const current = Array.isArray(opts.enabled_models)
        ? opts.enabled_models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        : [];
      const next = [...new Set([trimmedQuery, ...current])];
      await updateProviderModels(targetProviderForAdd, next);
      setQuery("");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled(
        providers.map((p) => syncProviderModelsIPC({ providerId: p.id }).catch(() => null)),
      );
      await queryClient.invalidateQueries({ queryKey: providersQueryKey() });
    } finally {
      setRefreshing(false);
    }
  };

  if (providers.length === 0) return null;

  return (
    <div
      data-testid="models-toggle-card"
      className="rounded-xl border border-border/60 bg-[var(--surface)] overflow-hidden"
    >
      {/* Top search / add bar + refresh button (Cursor P3 style) */}
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border/40">
        <div className="flex items-center gap-2 flex-1 h-8 px-2.5 rounded-lg border border-border/60 bg-[var(--background)]/40 focus-within:border-border transition-colors">
          <MagnifyingGlassIcon size={13} className="text-muted-foreground shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              } else if (e.key === "Enter" && trimmedQuery && !exactExists && targetProviderForAdd) {
                e.preventDefault();
                void handleAddCustomModel();
              }
            }}
            placeholder={isZh ? "搜索或添加模型" : "Add or search model"}
            aria-label={isZh ? "搜索或添加模型" : "Add or search model"}
            className="w-full bg-transparent text-[12.5px] text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
          />
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          title={isZh ? "刷新模型列表" : "Refresh models"}
          aria-label={isZh ? "刷新模型列表" : "Refresh models"}
          className="h-8 w-8 shrink-0 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-[var(--surface-hover)] transition-colors disabled:opacity-40"
        >
          <ArrowClockwiseIcon size={14} className={cn(refreshing && "animate-spin")} />
        </button>
      </div>

      {/* Inline quick-add row when query doesn't match an existing model */}
      {trimmedQuery && !exactExists && targetProviderForAdd && (
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-border/40 bg-muted/20">
          <span className="text-[12.5px] text-muted-foreground truncate">
            {isZh
              ? `添加「${trimmedQuery}」到 ${targetProviderForAdd.name}`
              : `Add "${trimmedQuery}" to ${targetProviderForAdd.name}`}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busyKey !== null}
            onClick={() => void handleAddCustomModel()}
          >
            <PlusIcon size={12} />
            {isZh ? "添加" : "Add"}
          </Button>
        </div>
      )}

      {/* Flat toggle rows */}
      <div className="divide-y divide-border/40 max-h-[420px] overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="px-4 py-6 text-center text-[12.5px] text-muted-foreground">
            {isZh ? "没有匹配的模型" : "No matching models"}
          </div>
        ) : (
          filtered.map((row) => {
            const isBusy = busyKey === row.key;
            return (
              <div
                key={row.key}
                className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-[var(--surface-hover)]/35 transition-colors"
              >
                <div className="min-w-0 flex items-center gap-2">
                  <span className="text-[13px] text-foreground truncate">
                    {row.displayName}
                  </span>
                  {row.displayName !== row.modelId && (
                    <span className="text-[11.5px] font-mono text-muted-foreground/70 truncate hidden sm:inline">
                      {row.modelId}
                    </span>
                  )}
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground shrink-0">
                    {row.providerName}
                  </span>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={row.enabled}
                  aria-label={`${row.displayName} (${row.providerName})`}
                  disabled={isBusy}
                  onClick={() => void handleToggle(row)}
                  className={cn(
                    "relative w-9 h-5 rounded-full transition-colors duration-150 shrink-0",
                    row.enabled
                      ? "bg-accent"
                      : "bg-[rgba(0,0,0,0.16)] dark:bg-[rgba(255,255,255,0.16)]",
                    isBusy && "opacity-50 cursor-wait",
                  )}
                >
                  <span
                    className={cn(
                      "absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform duration-150",
                      row.enabled ? "translate-x-4" : "translate-x-0",
                    )}
                  />
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

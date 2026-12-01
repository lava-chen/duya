/**
 * packages/ui/src/components/providers/ProviderPickerView.tsx
 *
 * Step 1 of the "add a provider" flow — VoxDesk-style two-pane categorized picker
 * built strictly with Duya's UI base components and theme variables:
 * - Top full-width search bar (Cmd/Ctrl+F, Escape to clear, matches aliases & domains)
 * - Left vertical category nav with live counts (All / OAuth / Vendor / Thirdparty / Cloud / Local)
 * - Right 2-column preset cards with CN/Intl family collapsing, configured badge, and OAuth badge
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_CATALOG,
  PRESET_GROUP_ORDER,
  catalogFamilyVersions,
  collapseCatalogFamilies,
  matchesCatalogQuery,
  presetDomain,
  resolveCatalogGroup,
  type ProviderCatalogEntry,
  type ProviderPresetGroup,
} from '@duya/ai';
import {
  ArrowLeftIcon,
  CheckCircleIcon,
  KeyIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  XIcon,
} from '@/components/icons';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { PresetIcon } from '@/components/settings/PresetIcon';
import { QUICK_PRESETS, getPreset, type QuickPreset } from '@/lib/provider-presets';
import { useProvidersQuery } from '@/lib/providers/hooks/useProvidersQuery';
import { useConversationStore } from '@/stores/conversation-store';
import { useTranslation } from '@/hooks/useTranslation';
import { cn } from '@/lib/utils';
import { ProviderQuickConnect } from './ProviderQuickConnect';
import type { RendererLlmProviderDTO } from '@/lib/providers/ipc-types';

type PickerTab = 'all' | ProviderPresetGroup;

const GROUP_LABELS: Record<ProviderPresetGroup, { zh: string; en: string }> = {
  oauth: { zh: '登录授权', en: 'Sign In' },
  vendor: { zh: '模型厂商', en: 'Vendors' },
  thirdparty: { zh: '第三方平台', en: 'Aggregators' },
  cloud: { zh: '云服务商', en: 'Cloud' },
  local: { zh: '本地', en: 'Local' },
};

/** Fields the quick-connect panel knows how to collect. */
const QUICK_FIELDS = new Set(['name', 'api_key', 'base_url']);

function isQuickConnectPreset(preset: QuickPreset): boolean {
  if (preset.oauthProviderId) return true;
  return preset.fields.every((f) => QUICK_FIELDS.has(f));
}

const CUSTOM_KEYS = new Set(['custom-openai', 'custom-anthropic']);

export function ProviderPickerView() {
  const { t, locale } = useTranslation();
  const isZh = locale !== 'en';
  const setSettingsTab = useConversationStore((s) => s.setSettingsTab);
  const enterProviderEdit = useConversationStore((s) => s.enterProviderEdit);
  const { data: providers = [] } = useProvidersQuery();

  const [selected, setSelected] = useState<QuickPreset | null>(null);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<PickerTab>('all');
  const searchRef = useRef<HTMLInputElement>(null);

  // Cmd/Ctrl+F focuses the provider search input.
  useEffect(() => {
    if (selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    globalThis.addEventListener('keydown', onKeyDown, true);
    return () => globalThis.removeEventListener('keydown', onKeyDown, true);
  }, [selected]);

  const allChatEntries = useMemo(
    () => BUILTIN_CATALOG.list().filter((entry) => entry.category !== 'media'),
    [],
  );

  const groupedEntries = useMemo(
    () => allChatEntries.filter((entry) => !CUSTOM_KEYS.has(entry.id) && resolveCatalogGroup(entry) !== undefined),
    [allChatEntries],
  );

  const customPresets = useMemo(
    () => QUICK_PRESETS.filter((p) => CUSTOM_KEYS.has(p.key)),
    [],
  );

  // Match query first, then collapse CN/Intl families into one card per vendor.
  const matchingEntries = useMemo(() => {
    const filtered = groupedEntries.filter((entry) => matchesCatalogQuery(entry, query));
    return collapseCatalogFamilies(filtered);
  }, [groupedEntries, query]);

  const countFor = (group: ProviderPresetGroup) =>
    matchingEntries.filter((entry) => resolveCatalogGroup(entry) === group).length;

  const shownEntries = useMemo(
    () =>
      tab === 'all'
        ? matchingEntries
        : matchingEntries.filter((entry) => resolveCatalogGroup(entry) === tab),
    [matchingEntries, tab],
  );

  const sectionedEntries = useMemo(() => {
    return PRESET_GROUP_ORDER.map((group) => ({
      group,
      items: shownEntries.filter((entry) => resolveCatalogGroup(entry) === group),
    })).filter((section) => section.items.length > 0);
  }, [shownEntries]);

  const findConfiguredProvider = (
    preset: QuickPreset,
  ): RendererLlmProviderDTO | undefined => {
    if (preset.oauthProviderId === 'openai-codex') {
      return providers.find(
        (p) => p.id === 'openai-codex' || p.baseUrl.includes('chatgpt.com/backend-api'),
      );
    }
    return providers.find(
      (p) =>
        p.protocol === preset.protocol &&
        (preset.baseUrl === '' || p.baseUrl.startsWith(preset.baseUrl)),
    );
  };

  const findConfiguredForEntry = (entry: ProviderCatalogEntry): RendererLlmProviderDTO | undefined => {
    const versions = catalogFamilyVersions(entry, allChatEntries);
    for (const version of versions) {
      const preset = getPreset(version.id);
      if (!preset) continue;
      const found = findConfiguredProvider(preset);
      if (found) return found;
    }
    return undefined;
  };

  const handlePickPreset = (preset: QuickPreset) => {
    if (isQuickConnectPreset(preset)) {
      setSelected(preset);
    } else {
      enterProviderEdit({ presetKey: preset.key });
    }
  };

  const handlePickEntry = (entry: ProviderCatalogEntry) => {
    const preset = getPreset(entry.id);
    if (!preset) return;
    handlePickPreset(preset);
  };

  const handleBack = () => {
    if (selected) {
      setSelected(null);
    } else {
      setSettingsTab('providers');
    }
  };

  const handleAdvanced = () => {
    if (!selected) return;
    const existing = findConfiguredProvider(selected);
    if (existing) {
      enterProviderEdit({ providerId: existing.id });
    } else {
      enterProviderEdit({ presetKey: selected.key });
    }
  };

  if (selected) {
    return (
      <ProviderQuickConnect
        preset={selected}
        existingProvider={findConfiguredProvider(selected) ?? null}
        onSelectPreset={(nextPreset) => setSelected(nextPreset)}
        onBack={handleBack}
        onAdvanced={handleAdvanced}
        onConnected={() => setSettingsTab('providers')}
      />
    );
  }

  const searching = query.trim().length > 0;

  const renderEntryCard = (entry: ProviderCatalogEntry) => {
    const configured = !!findConfiguredForEntry(entry);
    const versions = catalogFamilyVersions(entry, allChatEntries);
    const domain = presetDomain(entry);
    const detail =
      versions.length > 1
        ? `${domain} · ${versions.length} ${isZh ? '个版本' : 'regions'}`
        : domain || entry.descriptionZh;

    return (
      <button
        key={entry.id}
        type="button"
        onClick={() => handlePickEntry(entry)}
        data-testid={`provider-picker-option-${entry.id}`}
        className={cn(
          'group flex items-center gap-3.5 p-3.5 rounded-xl border text-left',
          'bg-surface/40 border-border/50 hover:border-accent/40',
          'hover:bg-surface/70 hover:shadow-sm transition-all duration-150',
        )}
      >
        <div
          className="shrink-0 w-9 h-9 rounded-lg bg-muted flex items-center justify-center group-hover:scale-105 transition-transform"
          style={entry.iconColor ? { color: entry.iconColor } : undefined}
        >
          <PresetIcon iconKey={entry.iconKey} size={20} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium text-foreground truncate">
              {entry.name}
            </span>
            {entry.oauthProviderId && (
              <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md font-medium bg-accent/15 text-accent shrink-0">
                <KeyIcon size={9} />
                {isZh ? '登录' : 'OAuth'}
              </span>
            )}
            {configured && (
              <span
                data-testid={`provider-picker-configured-${entry.id}`}
                className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md font-semibold bg-green-500/15 text-green-700 dark:text-green-300 shrink-0"
              >
                <CheckCircleIcon size={10} fill="currentColor" />
                {t('provider.configured')}
              </span>
            )}
          </div>
          <div className="text-xs text-muted-foreground truncate mt-0.5">
            {detail}
          </div>
        </div>
        <div className="shrink-0 w-7 h-7 rounded-lg bg-accent/10 text-accent flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
          <PlusIcon size={14} />
        </div>
      </button>
    );
  };

  return (
    <div data-testid="provider-picker-view" className="space-y-4 max-w-4xl">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={handleBack}
          data-testid="provider-picker-back"
          className="shrink-0"
        >
          <ArrowLeftIcon size={16} />
          <span className="hidden sm:inline">{t('common.back')}</span>
        </Button>
        <h1 className="text-lg font-semibold text-foreground">
          {t('provider.addProvider')}
        </h1>
      </div>

      {/* Main two-pane picker card */}
      <div className="rounded-2xl border border-border/50 bg-surface/30 overflow-hidden">
        {/* Top search bar */}
        <div className="flex items-center gap-2 px-3.5 py-2.5 border-b border-border/50 bg-surface/50">
          <MagnifyingGlassIcon size={15} className="text-muted-foreground shrink-0" />
          <Input
            ref={searchRef}
            aria-label={isZh ? '搜索服务商' : 'Search providers'}
            placeholder={isZh ? '搜索服务商名称、别名、网址或模型…' : 'Search providers, domains, or models…'}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
            className="border-0 bg-transparent shadow-none focus-visible:ring-0 h-8 px-1 text-sm"
          />
          {query && (
            <button
              type="button"
              aria-label={isZh ? '清空搜索' : 'Clear search'}
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/60"
            >
              <XIcon size={14} />
            </button>
          )}
        </div>

        {/* Left category sidebar + right card grid */}
        <div className="flex flex-col md:flex-row min-h-[420px]">
          <nav
            aria-label={isZh ? '按分类筛选' : 'Filter by category'}
            className="flex md:flex-col gap-1 p-2.5 border-b md:border-b-0 md:border-r border-border/50 md:w-44 shrink-0 overflow-x-auto bg-surface/20"
          >
            <button
              type="button"
              aria-current={tab === 'all' ? 'page' : undefined}
              onClick={() => setTab('all')}
              className={cn(
                'flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors whitespace-nowrap',
                tab === 'all'
                  ? 'bg-accent/12 text-accent font-medium'
                  : 'text-muted-foreground hover:text-foreground hover:bg-surface/60',
              )}
            >
              <span>{isZh ? '全部' : 'All'}</span>
              <span className="text-xs opacity-75">{matchingEntries.length}</span>
            </button>
            {PRESET_GROUP_ORDER.map((group) => {
              const count = countFor(group);
              const label = isZh ? GROUP_LABELS[group].zh : GROUP_LABELS[group].en;
              return (
                <button
                  key={group}
                  type="button"
                  aria-current={tab === group ? 'page' : undefined}
                  onClick={() => setTab(group)}
                  className={cn(
                    'flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors whitespace-nowrap',
                    tab === group
                      ? 'bg-accent/12 text-accent font-medium'
                      : 'text-muted-foreground hover:text-foreground hover:bg-surface/60',
                    searching && count === 0 && 'opacity-45',
                  )}
                >
                  <span>{label}</span>
                  <span className="text-xs opacity-75">{count}</span>
                </button>
              );
            })}
          </nav>

          {/* Right list */}
          <div className="flex-1 p-4 space-y-5 overflow-y-auto max-h-[62vh]">
            {searching && shownEntries.length === 0 ? (
              <div className="py-10 text-center space-y-3">
                <p className="text-sm font-medium text-foreground">
                  {isZh ? `没有找到「${query.trim()}」` : `No match for "${query.trim()}"`}
                </p>
                <div className="flex items-center justify-center gap-2">
                  {customPresets.map((cp) => (
                    <Button
                      key={cp.key}
                      variant="secondary"
                      size="sm"
                      onClick={() => handlePickPreset(cp)}
                    >
                      {cp.name}
                    </Button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {!searching && tab === 'all' && customPresets.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {customPresets.map((cp) => (
                      <button
                        key={cp.key}
                        type="button"
                        onClick={() => handlePickPreset(cp)}
                        data-testid={`provider-picker-option-${cp.key}`}
                        className={cn(
                          'group flex items-center gap-3.5 p-3.5 rounded-xl border border-dashed text-left',
                          'bg-surface/30 border-border/60 hover:border-accent/40',
                          'hover:bg-surface/60 transition-all duration-150',
                        )}
                      >
                        <div className="shrink-0 w-9 h-9 rounded-lg bg-muted flex items-center justify-center">
                          <PresetIcon iconKey={cp.iconKey} size={20} />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium text-foreground truncate">
                            {cp.name}
                          </div>
                          <div className="text-xs text-muted-foreground truncate mt-0.5">
                            {cp.descriptionZh}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                )}

                {tab === 'all' ? (
                  sectionedEntries.map((section) => (
                    <section key={section.group} className="space-y-2.5">
                      <h2 className="text-xs font-medium text-muted-foreground px-0.5">
                        {isZh ? GROUP_LABELS[section.group].zh : GROUP_LABELS[section.group].en}
                      </h2>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {section.items.map(renderEntryCard)}
                      </div>
                    </section>
                  ))
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {shownEntries.map(renderEntryCard)}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

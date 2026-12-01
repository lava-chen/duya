import type { AuthType } from '../auth/types.js';
import { BUILTIN_CATALOG_ENTRIES } from './catalog-data.js';

export type CatalogProtocol =
  | 'anthropic'
  | 'openai-chat'
  | 'openai-responses'
  | 'openrouter'
  | 'gemini'
  | 'ollama'
  | 'bedrock'
  | 'vertex';

/** Visual / organizational group for provider pickers (Desktop & TUI). */
export type ProviderPresetGroup =
  | 'oauth'
  | 'vendor'
  | 'thirdparty'
  | 'cloud'
  | 'local';

/** Region variant for providers that offer separate CN and International sites. */
export type ProviderPresetRegion = 'cn' | 'intl';

/** Supported third-party OAuth provider identifiers. */
export type ProviderOAuthId = 'openai-codex' | 'openrouter';

/** Display order for preset groups in pickers. */
export const PRESET_GROUP_ORDER: readonly ProviderPresetGroup[] = [
  'oauth',
  'vendor',
  'thirdparty',
  'cloud',
  'local',
];

export interface CatalogModel {
  modelId: string;
  displayName: string;
  /** Optional upstream model id consumed by the frontend (falls back to modelId). */
  upstreamModelId?: string;
}

export interface ProviderCatalogEntry {
  id: string;                 // Stable id, maps to frontend VendorPreset.key
  name: string;
  descriptionZh: string;
  protocol: CatalogProtocol;
  authTypes: AuthType[];
  baseUrl: string;
  iconKey: string;
  defaultModels: CatalogModel[];
  sdkProxyOnly?: boolean;
  /** Default env overrides (migrated from frontend defaultEnvOverrides). */
  envOverrides?: Record<string, string>;
  /** Form fields the frontend should show when configuring this provider. */
  fields?: string[];
  /** Provider category, used to filter media presets from chat options. */
  category?: 'chat' | 'media';
  /** Picker category group (VoxDesk / Pi style). */
  group?: ProviderPresetGroup;
  /** Family id shared by CN / International variants of the same vendor. */
  family?: string;
  /** Region variant when `family` is set. */
  region?: ProviderPresetRegion;
  /** Search aliases (Chinese names, brand names, domains). */
  aliases?: string[];
  /** Third-party OAuth login provider id when supported. */
  oauthProviderId?: ProviderOAuthId;
  /** True when the provider runs locally and does not require an API key. */
  isLocal?: boolean;
  meta?: {
    apiKeyUrl?: string;
    docsUrl?: string;
    pricingUrl?: string;
    statusPageUrl?: string;
    billingModel?: 'pay_as_you_go' | 'coding_plan' | 'token_plan' | 'free' | 'self_hosted' | 'subscription';
    notes?: string[];
  };
  // ── Domain fields (for frontend LlmProviderService / ModelSyncService / etc.) ──
  /** Domain category for the provider entity. */
  providerCategory?: 'official' | 'aggregator' | 'custom' | 'local' | 'managed' | 'proxy';
  /** Auth form fields for the settings UI. */
  authFields?: Array<{ key: string; label: string; secret: boolean; required: boolean }>;
  /** Model source strategy for the provider. */
  modelsSource?:
    | { type: 'static' }
    | { type: 'openai-compatible-models'; path?: string }
    | { type: 'custom-url'; url: string };
  /** Display labels for defaultModels when source is 'static'. */
  defaultModelLabels?: Record<string, string>;
  /** Candidate endpoints for future speed-test / auto-select. */
  endpointCandidates?: string[];
  /** Icon color for UI rendering. */
  iconColor?: string;
  /** Provider website URL. */
  websiteUrl?: string;
  /** Legacy protocol name (e.g. 'openai-compatible', 'ollama') for migration UI. */
  legacyProtocol?: string;
}

export interface ProviderCatalog {
  list(): readonly ProviderCatalogEntry[];
  get(id: string): ProviderCatalogEntry | undefined;
  byProtocol(protocol: CatalogProtocol): readonly ProviderCatalogEntry[];
}

export function createProviderCatalog(entries: readonly ProviderCatalogEntry[]): ProviderCatalog {
  const map = new Map(entries.map((e) => [e.id, e]));
  return {
    list: () => entries,
    get: (id) => map.get(id),
    byProtocol: (protocol) => entries.filter((e) => e.protocol === protocol),
  };
}

/** Infer the picker group when an entry does not declare one explicitly. */
export function resolveCatalogGroup(entry: ProviderCatalogEntry): ProviderPresetGroup | undefined {
  if (entry.group) return entry.group;
  if (entry.providerCategory === 'custom') return undefined;
  if (entry.oauthProviderId && entry.authTypes.length === 1 && entry.authTypes[0] === 'oauth') {
    return 'oauth';
  }
  if (entry.isLocal || entry.providerCategory === 'local' || entry.protocol === 'ollama') {
    return 'local';
  }
  if (entry.providerCategory === 'managed' || entry.protocol === 'bedrock' || entry.protocol === 'vertex') {
    return 'cloud';
  }
  if (entry.providerCategory === 'aggregator' || entry.providerCategory === 'proxy' || entry.protocol === 'openrouter') {
    return 'thirdparty';
  }
  return 'vendor';
}

/** Extract display hostname (or host:port for local runtimes). */
export function presetDomain(entry: Pick<ProviderCatalogEntry, 'baseUrl' | 'websiteUrl' | 'isLocal' | 'protocol'>): string {
  const isLocal = entry.isLocal || entry.protocol === 'ollama' || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(entry.baseUrl);
  const raw = isLocal ? entry.baseUrl : (entry.websiteUrl || entry.baseUrl);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\./, '');
    if ((/^\d+\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost') && url.port) {
      return `${host}:${url.port}`;
    }
    return host;
  } catch {
    return '';
  }
}

const DOMAIN_PREFIXES = /^(www|api|open|platform|console|cloud|dashboard|app)\./;
const DOMAIN_SUFFIXES = /(\.(com|cn|ai|io|net|org|dev|app|top|xyz|cc|co|me|tech|site|pro|vip|us|hk|jp))+$/;

function domainBody(domain: string): string {
  return domain
    .replace(/:\d+$/, '')
    .replace(DOMAIN_PREFIXES, '')
    .replace(DOMAIN_SUFFIXES, '');
}

/** Match a catalog entry against a multi-word search query (name, id, aliases, domain, models). */
export function matchesCatalogQuery(entry: ProviderCatalogEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const domain = presetDomain(entry);
  const texts = [
    entry.id,
    entry.name,
    entry.descriptionZh,
    ...(entry.aliases ?? []),
    ...entry.defaultModels.map((m) => `${m.modelId} ${m.displayName}`),
    domainBody(domain),
    entry.oauthProviderId ? 'oauth login 登录 授权' : '',
  ];
  const haystack = texts.join(' ').toLowerCase();
  const host = domain.toLowerCase();
  return needle
    .split(/\s+/)
    .every((part) => haystack.includes(part) || (part.includes('.') && host.includes(part)));
}

/** Collapse CN/Intl variants sharing a `family` into one representative entry per family. */
export function collapseCatalogFamilies(entries: readonly ProviderCatalogEntry[]): ProviderCatalogEntry[] {
  const seenFamilies = new Set<string>();
  const out: ProviderCatalogEntry[] = [];
  for (const entry of entries) {
    if (!entry.family) {
      out.push(entry);
      continue;
    }
    if (seenFamilies.has(entry.family)) continue;
    seenFamilies.add(entry.family);
    out.push(entry);
  }
  return out;
}

/** Return all region variants in the same family as `entry` (ordered CN before Intl). */
export function catalogFamilyVersions(
  entry: ProviderCatalogEntry,
  allEntries: readonly ProviderCatalogEntry[] = BUILTIN_CATALOG_ENTRIES,
): ProviderCatalogEntry[] {
  if (!entry.family) return [entry];
  const members = allEntries.filter((candidate) => candidate.family === entry.family);
  if (members.length <= 1) return [entry];
  return [...members].sort((a, b) => {
    const rank = (r?: ProviderPresetRegion) => (r === 'cn' ? 0 : r === 'intl' ? 1 : 2);
    return rank(a.region) - rank(b.region);
  });
}

export const BUILTIN_CATALOG = createProviderCatalog(BUILTIN_CATALOG_ENTRIES);
export { BUILTIN_CATALOG_ENTRIES };

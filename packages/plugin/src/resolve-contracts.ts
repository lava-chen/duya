import { isHarnessTemplateTrustTier, type PluginUserConfig } from "./manifest.js";
import type { DiscoveredPlugin } from "./plan.js";

/**
 * Capability ids match exactly. `duya.harness.worker/v2` does not satisfy a
 * consumer of `duya.harness.worker/v1`; the major version is part of the id.
 */
export interface ContractDiagnostic {
  readonly level: "warn" | "error";
  readonly code: string;
  readonly message: string;
  readonly pluginId?: string;
  readonly slot?: string;
  readonly capability?: string;
}

export interface ResolvedContractBinding {
  readonly slot: string;
  readonly capability: string;
  readonly consumerPluginId: string;
  readonly providerPluginId: string;
  readonly harnessName: string;
  readonly pluginDir: string;
  readonly optional: boolean;
}

export interface HarnessTemplateCandidate {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly harnessName: string;
  readonly trustTier: string;
}

export interface ContractResolution {
  readonly bindings: readonly ResolvedContractBinding[];
  readonly diagnostics: readonly ContractDiagnostic[];
  /** Enabled, trust-allowlisted harness templates other than pinned plugins. */
  readonly externalHarnesses: readonly HarnessTemplateCandidate[];
}

export interface ResolveContractBindingsParams {
  readonly plugins: readonly DiscoveredPlugin[];
  readonly config?: PluginUserConfig;
  /** Plugin ids that stay enabled even when listed in `disabled` or omitted from `enabled`. */
  readonly pinnedPluginIds?: readonly string[];
}

interface HarnessOffer {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly capabilityId: string;
  readonly harnessName: string;
  readonly priority: number;
  readonly trustTier: string | undefined;
  readonly trusted: boolean;
}

interface IndexedPlugin {
  readonly plugin: DiscoveredPlugin;
  readonly enabled: boolean;
  readonly offers: readonly HarnessOffer[];
}

const FALLBACK = "Falling back to preferred plugins, then provider priority.";

export function formatContractDiagnostic(diagnostic: ContractDiagnostic): string {
  return JSON.stringify({
    level: diagnostic.level,
    code: diagnostic.code,
    ...(diagnostic.pluginId ? { pluginId: diagnostic.pluginId } : {}),
    ...(diagnostic.slot ? { slot: diagnostic.slot } : {}),
    ...(diagnostic.capability ? { capability: diagnostic.capability } : {}),
    message: diagnostic.message,
  });
}

/**
 * Late-binds `contracts.consumes` after every plugin is known.
 * A bad `contractBindings` entry warns and falls through; it does not throw.
 */
export function resolveContractBindings(params: ResolveContractBindingsParams): ContractResolution {
  const diagnostics: ContractDiagnostic[] = [];
  const seen = new Set<string>();
  const warn = (diagnostic: ContractDiagnostic) => {
    const key = `${diagnostic.code}\0${diagnostic.pluginId ?? ""}\0${diagnostic.capability ?? ""}\0${diagnostic.slot ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diagnostic);
  };

  const pinned = new Set(params.pinnedPluginIds ?? []);
  const config = params.config ?? {};
  const disabled = new Set(config.disabled ?? []);
  const enabledAllow = config.enabled && config.enabled.length > 0 ? new Set(config.enabled) : null;
  const isEnabled = (id: string) => pinned.has(id) || (!disabled.has(id) && (!enabledAllow || enabledAllow.has(id)));

  const deduped = new Map<string, DiscoveredPlugin>();
  for (const plugin of params.plugins) {
    const prev = deduped.get(plugin.manifest.id);
    if (prev) {
      warn({
        level: "warn",
        code: "DUPLICATE_PLUGIN_ID",
        pluginId: plugin.manifest.id,
        message: `Plugin "${plugin.manifest.id}" from ${plugin.source} overrides an earlier manifest from ${prev.source}.`,
      });
    }
    deduped.set(plugin.manifest.id, plugin);
  }

  const indexed = new Map<string, IndexedPlugin>();
  for (const plugin of deduped.values()) {
    const enabled = isEnabled(plugin.manifest.id);
    const offers = indexHarnessOffers(plugin, enabled, warn);
    indexed.set(plugin.manifest.id, { plugin, enabled, offers });
  }

  const bindings: ResolvedContractBinding[] = [];
  for (const entry of indexed.values()) {
    if (!entry.enabled) continue;
    for (const consume of entry.plugin.manifest.contracts?.consumes ?? []) {
      const binding = bindSlot(entry, consume, indexed, config.contractBindings ?? {}, warn);
      if (binding) bindings.push(binding);
    }
  }

  const externalHarnesses = externalTemplates(indexed, pinned, warn);
  return { bindings, diagnostics, externalHarnesses };
}

function indexHarnessOffers(
  plugin: DiscoveredPlugin,
  enabled: boolean,
  warn: (diagnostic: ContractDiagnostic) => void,
): HarnessOffer[] {
  const offers: HarnessOffer[] = [];
  const manifest = plugin.manifest;
  const declared = manifest.agent?.harnessName;
  for (const provide of manifest.contracts?.provides ?? []) {
    if (provide.kind !== "harness") continue;
    if (!provide.harnessName || !declared || provide.harnessName !== declared) {
      warn({
        level: "warn",
        code: "CONTRACT_PROVIDER_INVALID",
        pluginId: manifest.id,
        capability: provide.id,
        message: `Harness contract "${provide.id}" on "${manifest.id}" must set harnessName to the plugin agent harnessName.`,
      });
      continue;
    }
    const trusted = isHarnessTemplateTrustTier(provide.trustTier);
    if (enabled && !trusted) {
      warn({
        level: "warn",
        code: "HARNESS_TRUST_REJECTED",
        pluginId: manifest.id,
        capability: provide.id,
        message: `Harness contract "${provide.id}" on "${manifest.id}" uses trust tier "${provide.trustTier ?? "unset"}", which cannot register a harness template.`,
      });
    }
    offers.push({
      pluginId: manifest.id,
      pluginDir: plugin.pluginDir,
      capabilityId: provide.id,
      harnessName: provide.harnessName,
      priority: provide.priority ?? 0,
      trustTier: provide.trustTier,
      trusted,
    });
  }
  return offers;
}

function bindSlot(
  consumer: IndexedPlugin,
  consume: { slot: string; capability: string; preferredPlugins?: readonly string[]; optional?: boolean },
  indexed: ReadonlyMap<string, IndexedPlugin>,
  contractBindings: Readonly<Record<string, string>>,
  warn: (diagnostic: ContractDiagnostic) => void,
): ResolvedContractBinding | null {
  const optional = consume.optional !== false;
  const candidates = candidatesFor(consume.capability, indexed);
  const boundId = contractBindings[consume.capability];
  let selected: HarnessOffer | undefined;

  if (boundId) {
    const target = indexed.get(boundId);
    const slot = { slot: consume.slot, capability: consume.capability };
    if (!target) {
      warn({
        level: "warn",
        code: "CONTRACT_BINDING_MISSING",
        pluginId: boundId,
        ...slot,
        message: `Contract binding for ${consume.capability} points at "${boundId}", which is not installed. ${FALLBACK}`,
      });
    } else if (!target.enabled) {
      warn({
        level: "warn",
        code: "CONTRACT_BINDING_DISABLED",
        pluginId: boundId,
        ...slot,
        message: `Contract binding for ${consume.capability} points at "${boundId}", which is disabled. ${FALLBACK}`,
      });
    } else if (!target.offers.some((offer) => offer.capabilityId === consume.capability)) {
      warn({
        level: "warn",
        code: "CONTRACT_BINDING_VERSION_MISMATCH",
        pluginId: boundId,
        ...slot,
        message: `Plugin "${boundId}" does not provide ${consume.capability}. ${FALLBACK}`,
      });
    } else if (!target.offers.some((offer) => offer.capabilityId === consume.capability && offer.trusted)) {
      // Trust rejection was already recorded while indexing the provider.
    } else {
      selected = bestOffer(target.offers.filter((offer) => offer.capabilityId === consume.capability && offer.trusted));
    }
  }

  if (!selected) selected = pickFallback(candidates, consume.preferredPlugins ?? []);
  if (!selected) {
    warn({
      level: optional ? "warn" : "error",
      code: optional ? "CONTRACT_UNBOUND" : "CONTRACT_REQUIRED_MISSING",
      pluginId: consumer.plugin.manifest.id,
      slot: consume.slot,
      capability: consume.capability,
      message: optional
        ? `Optional slot "${consume.slot}" (${consume.capability}) has no provider.`
        : `Required slot "${consume.slot}" (${consume.capability}) has no provider.`,
    });
    return null;
  }

  return {
    slot: consume.slot,
    capability: consume.capability,
    consumerPluginId: consumer.plugin.manifest.id,
    providerPluginId: selected.pluginId,
    harnessName: selected.harnessName,
    pluginDir: selected.pluginDir,
    optional,
  };
}

function candidatesFor(capability: string, indexed: ReadonlyMap<string, IndexedPlugin>): HarnessOffer[] {
  const offers: HarnessOffer[] = [];
  for (const entry of indexed.values()) {
    if (!entry.enabled) continue;
    const match = bestOffer(entry.offers.filter((offer) => offer.capabilityId === capability && offer.trusted));
    if (match) offers.push(match);
  }
  return offers;
}

function pickFallback(candidates: readonly HarnessOffer[], preferredPlugins: readonly string[]): HarnessOffer | undefined {
  for (const pluginId of preferredPlugins) {
    const preferred = candidates.find((offer) => offer.pluginId === pluginId);
    if (preferred) return preferred;
  }
  return [...candidates].sort((a, b) => b.priority - a.priority || a.pluginId.localeCompare(b.pluginId))[0];
}

function bestOffer(offers: readonly HarnessOffer[]): HarnessOffer | undefined {
  return [...offers].sort((a, b) => b.priority - a.priority || a.harnessName.localeCompare(b.harnessName))[0];
}

function externalTemplates(
  indexed: ReadonlyMap<string, IndexedPlugin>,
  pinned: ReadonlySet<string>,
  warn: (diagnostic: ContractDiagnostic) => void,
): HarnessTemplateCandidate[] {
  const byName = new Map<string, HarnessTemplateCandidate>();
  const plugins = [...indexed.values()].sort((a, b) => a.plugin.manifest.id.localeCompare(b.plugin.manifest.id));
  for (const entry of plugins) {
    if (!entry.enabled || pinned.has(entry.plugin.manifest.id)) continue;
    const trusted = entry.offers.filter((offer) => offer.trusted && offer.trustTier);
    const seenNames = new Set<string>();
    for (const offer of trusted) {
      if (seenNames.has(offer.harnessName)) continue;
      seenNames.add(offer.harnessName);
      const existing = byName.get(offer.harnessName);
      if (existing) {
        warn({
          level: "warn",
          code: "HARNESS_NAME_CONFLICT",
          pluginId: offer.pluginId,
          message: `Harness template "${offer.harnessName}" from "${offer.pluginId}" is already registered by "${existing.pluginId}".`,
        });
        continue;
      }
      byName.set(offer.harnessName, {
        pluginId: offer.pluginId,
        pluginDir: offer.pluginDir,
        harnessName: offer.harnessName,
        trustTier: offer.trustTier!,
      });
    }
  }
  return [...byName.values()];
}

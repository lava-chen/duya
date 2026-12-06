import type { PluginDependency, PluginManifest } from "./manifest.js";
import type { DiscoveredPlugin } from "./plan.js";

export interface PluginDependencyError {
  readonly code: "MISSING_DEPENDENCY" | "DEPENDENCY_CYCLE" | "MISSING_HARNESS";
  readonly pluginId: string;
  readonly targetPluginId?: string;
  readonly message: string;
}

export interface MissingOptionalDependency {
  readonly pluginId: string;
  readonly targetPluginId: string;
  readonly harnesses: readonly string[];
  readonly reason?: string;
}

export interface PluginDependencyResolution {
  readonly ok: boolean;
  /** Topologically sorted plugin IDs (dependencies appear before dependents). */
  readonly order: readonly string[];
  /** Deduplicated manifests keyed by plugin ID. */
  readonly manifestsById: Readonly<Record<string, PluginManifest>>;
  /** Derived allowed external harness templates per plugin, based only on loaded dependencies. */
  readonly allowedHarnessesByPlugin: Readonly<Record<string, readonly string[]>>;
  readonly missingOptional: readonly MissingOptionalDependency[];
  readonly errors: readonly PluginDependencyError[];
}

function toManifest(entry: PluginManifest | DiscoveredPlugin): PluginManifest {
  return "manifest" in entry ? entry.manifest : entry;
}

function providedHarnessName(manifest: PluginManifest): string | null {
  if (!manifest.agent) return null;
  return manifest.agent.harnessName ?? manifest.agent.name;
}

function resolveDependencyHarnesses(
  sourceId: string,
  dep: PluginDependency,
  target: PluginManifest,
  isRequired: boolean,
  errors: PluginDependencyError[],
): string[] {
  const provided = providedHarnessName(target);
  if (!dep.harnesses || dep.harnesses.length === 0) {
    return provided ? [provided] : [];
  }
  const matched: string[] = [];
  for (const requested of dep.harnesses) {
    if (provided === requested) {
      matched.push(requested);
    } else if (isRequired) {
      errors.push({
        code: "MISSING_HARNESS",
        pluginId: sourceId,
        targetPluginId: dep.pluginId,
        message: `Plugin "${sourceId}" requires harness "${requested}" from "${dep.pluginId}", which provides "${provided ?? "none"}".`,
      });
    }
  }
  return matched;
}

/**
 * Resolves Mod-style plugin dependencies (`dependencies` and `optionalDependencies`),
 * checks for missing hard dependencies and cycles, computes deterministic topological
 * load order, and derives each plugin's `allowed_harnesses` from loaded dependencies.
 */
export function resolvePluginDependencies(
  plugins: ReadonlyArray<PluginManifest | DiscoveredPlugin>,
): PluginDependencyResolution {
  const manifests = new Map<string, PluginManifest>();
  for (const entry of plugins) {
    const manifest = toManifest(entry);
    manifests.set(manifest.id, manifest);
  }

  const errors: PluginDependencyError[] = [];
  const missingOptional: MissingOptionalDependency[] = [];
  const edges = new Map<string, string[]>();
  const allowedHarnessesByPlugin: Record<string, string[]> = {};

  const sortedIds = [...manifests.keys()].sort();
  for (const id of sortedIds) {
    const manifest = manifests.get(id)!;
    const depsForNode: string[] = [];
    const allowedSet = new Set<string>();

    for (const dep of manifest.dependencies ?? []) {
      const target = manifests.get(dep.pluginId);
      if (!target) {
        errors.push({
          code: "MISSING_DEPENDENCY",
          pluginId: id,
          targetPluginId: dep.pluginId,
          message: `Plugin "${id}" requires missing plugin "${dep.pluginId}".`,
        });
        continue;
      }
      depsForNode.push(dep.pluginId);
      for (const harness of resolveDependencyHarnesses(id, dep, target, true, errors)) {
        allowedSet.add(harness);
      }
    }

    for (const opt of manifest.optionalDependencies ?? []) {
      const target = manifests.get(opt.pluginId);
      if (!target) {
        missingOptional.push({
          pluginId: id,
          targetPluginId: opt.pluginId,
          harnesses: [...(opt.harnesses ?? [])],
          ...(opt.reason ? { reason: opt.reason } : {}),
        });
        continue;
      }
      depsForNode.push(opt.pluginId);
      for (const harness of resolveDependencyHarnesses(id, opt, target, false, errors)) {
        allowedSet.add(harness);
      }
    }

    edges.set(id, [...new Set(depsForNode)].sort());
    allowedHarnessesByPlugin[id] = [...allowedSet].sort();
  }

  // 3-color DFS for deterministic topological sort and cycle reporting.
  const state = new Map<string, "unvisited" | "visiting" | "visited">();
  const stack: string[] = [];
  const order: string[] = [];

  const visit = (id: string): void => {
    const current = state.get(id) ?? "unvisited";
    if (current === "visited") return;
    if (current === "visiting") {
      const cycleStart = stack.indexOf(id);
      const cyclePath = [...stack.slice(cycleStart), id].join(" -> ");
      errors.push({
        code: "DEPENDENCY_CYCLE",
        pluginId: id,
        message: `Circular plugin dependency detected: ${cyclePath}`,
      });
      return;
    }

    state.set(id, "visiting");
    stack.push(id);
    for (const depId of edges.get(id) ?? []) {
      visit(depId);
    }
    stack.pop();
    state.set(id, "visited");
    order.push(id);
  };

  for (const id of sortedIds) {
    visit(id);
  }

  const manifestsById: Record<string, PluginManifest> = {};
  for (const id of sortedIds) {
    manifestsById[id] = manifests.get(id)!;
  }

  return {
    ok: errors.length === 0,
    order,
    manifestsById,
    allowedHarnessesByPlugin,
    missingOptional,
    errors,
  };
}

/**
 * Resolves plugin dependencies and throws a concise Error if any hard dependency
 * is missing or a cycle exists.
 */
export function assertPluginDependencies(
  plugins: ReadonlyArray<PluginManifest | DiscoveredPlugin>,
): PluginDependencyResolution {
  const resolution = resolvePluginDependencies(plugins);
  if (!resolution.ok) {
    throw new Error(
      `Plugin dependency resolution failed:\n${resolution.errors.map((e) => `- [${e.code}] ${e.message}`).join("\n")}`,
    );
  }
  return resolution;
}

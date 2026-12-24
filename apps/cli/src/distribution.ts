import { resolveHostLocalHarnesses } from "@duya/client/host";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessCommandRegistration, LocalHostHandle } from "@duya/client/host";
import type { AgentCommandDescriptor } from "@duya/plugin";
import type { GrantSpec } from "@duya-ai/protocol";
import {
  buildAgentSessionGrants,
  formatContractDiagnostic,
  type ContractBindingPlan,
  type ContractDiagnostic,
  type ContractResolution,
} from "@duya/plugin";
import {
  collectAgentCommands,
  loadAgentClientModules,
  type AgentClientModule,
} from "@duya/plugin/node";
import type { TuiAgentClientAction } from "./tui/extensions/types.js";
import pkg from "../package.json" with { type: "json" };

const require = createRequire(import.meta.url);
const CLI_PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

interface CliDistributionManifest {
  readonly duya?: {
    readonly bundledPlugins?: ReadonlyArray<string>;
    readonly defaultHarness?: string;
  };
}

/**
 * Resolves pre-installed plugin directories from:
 * 1. `DUYA_BUNDLED_PLUGINS_DIR` env override (empty string disables them),
 * 2. `<cliRoot>/bundled-plugins` (standalone packaged layout), and
 * 3. `package.json` `duya.bundledPlugins` package names resolved via Node module resolution.
 *
 * This list is a distribution concern only: pre-installed plugins enter the
 * same discovery, activation, and registration path as user and workspace
 * plugins and gain no runtime privilege from being listed here.
 */
export function resolveBundledPluginDirs(): string[] {
  const envOverride = process.env.DUYA_BUNDLED_PLUGINS_DIR;
  if (envOverride !== undefined) {
    return envOverride
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  const dirs: string[] = [];
  const staticBundledDir = path.join(CLI_PACKAGE_ROOT, "bundled-plugins");
  if (existsSync(staticBundledDir)) {
    dirs.push(staticBundledDir);
  }

  const manifest = pkg as CliDistributionManifest;
  for (const pkgName of manifest.duya?.bundledPlugins ?? []) {
    try {
      const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
      dirs.push(path.dirname(pkgJsonPath));
      continue;
    } catch {
      // Fallback for packages that export `./duya-plugin.json` without `./package.json`.
    }
    try {
      const pluginJsonPath = require.resolve(`${pkgName}/duya-plugin.json`);
      dirs.push(path.dirname(pluginJsonPath));
    } catch {
      // Distribution plugin package not installed; omit cleanly so core degrades gracefully.
    }
  }

  return [...new Set(dirs)];
}

/** Host-side permission posture applied to every agent's `ask` baseline grants. */
export type HostPermissionMode = "ask" | "auto-approve";

export interface CliDistributionContext {
  readonly bundledPluginDirs: ReadonlyArray<string>;
  readonly harnesses: HarnessCommandRegistration[];
  readonly harnessGrants: Readonly<Record<string, GrantSpec[]>>;
  readonly harnessProtocols: ReadonlyMap<string, { id: string; traits?: ReadonlyArray<string> }>;
  readonly agentClientCommands: ReadonlyMap<string, readonly AgentCommandDescriptor[]>;
  readonly approvalGatedResources: ReadonlyMap<string, readonly {
    resource: string;
    actions: readonly string[];
  }[]>;
  /** Grants of the resolved default harness, or an empty list when none is active. */
  readonly grants: GrantSpec[];
  readonly defaultHarnessName: string | null;
  readonly defaultProtocol: string | null;
  readonly defaultTraits: ReadonlyArray<string>;
  /** Agent-owned host client modules keyed by protocol id. */
  readonly agentClients: ReadonlyMap<string, AgentClientModule>;
  readonly bindingPlan: ContractBindingPlan;
  readonly contractResolution: ContractResolution;
  readonly diagnostics: ReadonlyArray<ContractDiagnostic>;
}

export interface ResolveCliDistributionOptions {
  /** Names of `agent.entrypoint.optionalArgs` groups the host enables for this run. */
  enableOptionalArgs?: readonly string[];
  /** When set, `<dataDir>/plugins` and `plugins.json` join contract resolution. */
  dataDir?: string;
  /** When set, `<cwd>/.duya/plugins` and `plugins.json` join contract resolution. */
  cwd?: string;
}

export async function resolveCliDistribution(
  permissionMode: HostPermissionMode = "ask",
  options: ResolveCliDistributionOptions = {},
): Promise<CliDistributionContext> {
  const bundledPluginDirs = resolveBundledPluginDirs();
  const { plugins, agents: resolved, workers, defaultHarnessName, resolution: contractResolution, diagnostics } =
    resolveHostLocalHarnesses({
      ...options,
      bundledPluginDirs,
      defaultHarness: (pkg as CliDistributionManifest).duya?.defaultHarness,
    });

  const harnesses: HarnessCommandRegistration[] = [
    ...resolved.map(({ name, spec, contractSlots }) => ({
      name, spec, ...(contractSlots ? { contractSlots } : {}),
    })),
    ...workers.map(({ name, spec }) => ({ name, spec })),
  ];

  const pluginsById = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin]));
  const workerOwners = new Map(workers.map(({ name, pluginId }) => [name, pluginId]));
  const activeIds = new Set(resolved.map(({ pluginId }) => pluginId));

  const harnessGrants: Record<string, GrantSpec[]> = Object.create(null);
  const approvalGatedResources = new Map<string, { resource: string; actions: readonly string[] }[]>();
  const harnessProtocols = new Map<string, { id: string; traits?: ReadonlyArray<string> }>();
  for (const reg of resolved) {
    const plugin = pluginsById.get(reg.pluginId);
    if (!plugin?.manifest.agent) continue;
    harnessProtocols.set(reg.name, plugin.manifest.agent.protocol);
    approvalGatedResources.set(reg.name, (plugin.manifest.agent.requires?.resources ?? [])
      .filter(requirement => requirement.policy === "ask"));
    harnessGrants[reg.name] = buildAgentSessionGrants(
      plugin.manifest,
      contractResolution.plan,
      {
        defaultResourcePolicy: permissionMode === "auto-approve" ? "allow" : "ask",
        // The manifest may mark a resource approval-gated, but the host running
        // in auto-approve owns the actual decision and grants it outright.
        approvalGatedPolicy: permissionMode === "auto-approve" ? "allow" : "ask",
        resourcePolicies: { "/fs": "allow" },
        baseAllowedHarnesses: [...workerOwners]
          .filter(([, owner]) => owner === reg.pluginId)
          .map(([name]) => name),
      },
    );
  }

  const defaultProtocol = defaultHarnessName ? harnessProtocols.get(defaultHarnessName) ?? null : null;

  const clientModules = await loadAgentClientModules(plugins, activeIds);
  diagnostics.push(...clientModules.diagnostics.map((diagnostic) => ({ ...diagnostic })));

  const commandResult = collectAgentCommands(plugins, activeIds);
  diagnostics.push(...commandResult.diagnostics.map((diagnostic) => ({ ...diagnostic })));

  const agentClientCommands = new Map<string, AgentCommandDescriptor[]>();
  for (const { protocolId, descriptor } of commandResult.commands) {
    const commands = agentClientCommands.get(protocolId) ?? [];
    commands.push(descriptor);
    agentClientCommands.set(protocolId, commands);
  }

  return {
    bundledPluginDirs,
    harnesses,
    harnessGrants,
    harnessProtocols,
    agentClientCommands,
    approvalGatedResources,
    grants: defaultHarnessName ? harnessGrants[defaultHarnessName] ?? [] : [],
    defaultHarnessName,
    defaultProtocol: defaultProtocol?.id ?? null,
    defaultTraits: defaultProtocol?.traits ?? [],
    agentClients: clientModules.byProtocol,
    bindingPlan: contractResolution.plan,
    contractResolution: { ...contractResolution, diagnostics },
    diagnostics,
  };
}

export { formatContractDiagnostic };

/** Fail closed when plugin preferences cannot be read during automatic work. */
export function dreamingPluginActive(dataDir: string, cwd: string): boolean {
  try {
    const { diagnostics, resolution } = resolveHostLocalHarnesses({ dataDir, cwd, bundledPluginDirs: resolveBundledPluginDirs() });
    return !diagnostics.some(diagnostic => diagnostic.code === "INVALID_PLUGIN_CONFIG") &&
      resolution.plan.activePluginIds.includes("builtin:duya-dreaming");
  } catch {
    return false;
  }
}

/**
 * Binds host-implemented agent client actions.
 *
 * The host owns the action registry; an agent can only reference an action id
 * through `contributes.agentCommands[].clientAction`. `permission-mode` flips the
 * policy of this session's approval-gated grants, which is a host operation on
 * grants the Kernel already issued.
 */
export function bindCliAgentClientAction(host: LocalHostHandle, distribution: CliDistributionContext): TuiAgentClientAction {
  return async (action, session, argument) => {
    if (action !== "permission-mode") {
      throw new Error("This Agent client action is unavailable");
    }
    if (argument !== "ask" && argument !== "auto-approve") {
      throw new Error("Usage: /permission <ask|auto-approve>");
    }
    if (session.environment?.environment.kind === "managed_container") {
      throw new Error("Auto sessions keep isolated workspace operations automatic and require separate approval for host operations.");
    }
    const { actor } = await host.client.actors.get(session.actorId);
    const requirements = actor.harness_spec.type === "template"
      ? distribution.approvalGatedResources.get(actor.harness_spec.name)
      : undefined;
    if (!requirements?.length) throw new Error("This Harness has no approval-gated resources.");
    const { grants } = await host.client.resources.grants(session.actorId);
    const changes = approvalGrantPolicyChanges(grants, argument, requirements);
    await host.client.resources.setGrantPolicies(session.actorId, changes);
    return `Permissions set to ${argument}`;
  };
}

/**
 * Flips the policy of grants the host issued with an `ask` baseline.
 *
 * Only unconstrained, unrevoked, non-expiring grants qualify, so a session's
 * contract-scoped or path-constrained grants are never silently widened.
 */
export function approvalGrantPolicyChanges(
  grants: ReadonlyArray<{ grant_id: string; resource_pattern: string; actions: readonly string[]; policy: string; revoked_at_ms: number | null; expires_at_ms: number | null; constraints: Record<string, unknown> }>,
  mode: HostPermissionMode,
  requirements: readonly { resource: string; actions: readonly string[] }[],
): Record<string, "ask" | "allow"> {
  const policy = mode === "ask" ? "ask" : "allow";
  const changes: Record<string, "ask" | "allow"> = {};
  for (const grant of grants) {
    if (grant.revoked_at_ms !== null || grant.expires_at_ms !== null) continue;
    if (grant.policy !== "ask" && grant.policy !== "allow") continue;
    if (!Object.values(grant.constraints).every((constraint) => constraint === null)) continue;
    if (!requirements.some(rule => rule.resource === grant.resource_pattern
      && grant.actions.length === rule.actions.length
      && grant.actions.every(action => rule.actions.includes(action)))) continue;
    changes[grant.grant_id] = policy;
  }
  return changes;
}

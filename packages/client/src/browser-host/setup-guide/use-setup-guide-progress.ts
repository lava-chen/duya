import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Connected, McpInventory, Models, PluginItem, PluginSkill } from "../configuration";
import type { RemoteMcpPort } from "../mcp-connection-port";
import {
  emptySetupGuideFacts,
  evaluateSetupGuideProgress,
  type SetupGuideFacts,
  type SetupGuideProgress,
} from "./setup-guide-progress";
import type { SetupGuideInteractionState } from "./setup-guide-storage";

const POLL_INTERVAL_MS = 10_000;
const RAW_ROUTE = "host:sessions";

interface SetupGuideConfigProbe {
  models(): Promise<Models>;
  mcp(): Promise<McpInventory[]>;
}

interface ProbeSnapshot {
  readonly forConnection: Connected | undefined;
  readonly ready: boolean;
  readonly accountCount: number;
  readonly profileCount: number;
  readonly modelCount: number;
  readonly rootSessionCount: number;
  readonly distinctWorkspaceCount: number;
  readonly hasForkedSession: boolean;
  readonly mcpServerCount: number;
  readonly mcpToolCount: number;
  readonly remoteMcpAccountCount: number;
  readonly personalSkillCount: number;
  readonly totalSkillCount: number;
}

const EMPTY_PROBE = (forConnection: Connected | undefined, ready: boolean): ProbeSnapshot => ({
  forConnection,
  ready,
  accountCount: 0,
  profileCount: 0,
  modelCount: 0,
  rootSessionCount: 0,
  distinctWorkspaceCount: 0,
  hasForkedSession: false,
  mcpServerCount: 0,
  mcpToolCount: 0,
  remoteMcpAccountCount: 0,
  personalSkillCount: 0,
  totalSkillCount: 0,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractActorWorkspace(actor: Record<string, unknown>): string | undefined {
  const env = isRecord(actor.environment) ? actor.environment : undefined;
  const workspace = env && isRecord(env.workspace) ? env.workspace : undefined;
  if (workspace && typeof workspace.cwd === "string" && workspace.cwd.trim().length > 0) {
    return workspace.cwd.trim();
  }
  if (workspace && Array.isArray(workspace.roots)) {
    const firstRoot = workspace.roots.find(
      (root): root is Record<string, unknown> => isRecord(root) && typeof root.path === "string" && root.path.trim().length > 0,
    );
    if (firstRoot && typeof firstRoot.path === "string") return firstRoot.path.trim();
  }
  if (Array.isArray(actor.mounts)) {
    const wsMount = actor.mounts.find(
      (mount): mount is Record<string, unknown> =>
        isRecord(mount) && mount.virtual_path === "/workspace" && typeof mount.host_path === "string" && mount.host_path.trim().length > 0,
    );
    if (wsMount && typeof wsMount.host_path === "string") return wsMount.host_path.trim();
  }
  return undefined;
}

async function probeModels(config: SetupGuideConfigProbe | undefined): Promise<{
  accountCount: number;
  profileCount: number;
  modelCount: number;
}> {
  if (!config || typeof config.models !== "function") {
    return { accountCount: 0, profileCount: 0, modelCount: 0 };
  }
  try {
    const result: unknown = await config.models();
    if (!isRecord(result)) return { accountCount: 0, profileCount: 0, modelCount: 0 };
    const accounts = Array.isArray(result.accounts) ? result.accounts : [];
    const profiles = Array.isArray(result.profiles)
      ? result.profiles.filter((profile) => isRecord(profile) && profile.id !== "default")
      : [];
    const catalog = Array.isArray(result.catalog) ? result.catalog : [];
    return {
      accountCount: accounts.length,
      profileCount: profiles.length,
      modelCount: catalog.length,
    };
  } catch {
    return { accountCount: 0, profileCount: 0, modelCount: 0 };
  }
}

async function probeSessions(connection: Connected): Promise<{
  rootSessionCount: number;
  distinctWorkspaceCount: number;
  hasForkedSession: boolean;
}> {
  const kernelUnknown: unknown = connection.kernel;
  if (!isRecord(kernelUnknown)) {
    return { rootSessionCount: 0, distinctWorkspaceCount: 0, hasForkedSession: false };
  }
  const actorsApi = isRecord(kernelUnknown.actors) ? kernelUnknown.actors : undefined;
  const listFn = actorsApi && typeof actorsApi.list === "function" ? actorsApi.list : undefined;
  if (!listFn) {
    return { rootSessionCount: 0, distinctWorkspaceCount: 0, hasForkedSession: false };
  }
  try {
    const reply: unknown = await (listFn as (args: { limit: number }) => Promise<unknown>).call(actorsApi, { limit: 50 });
    const actors = isRecord(reply) && Array.isArray(reply.actors) ? reply.actors : [];
    let rootSessionCount = 0;
    let hasForkedSession = false;
    const workspaces = new Set<string>();
    for (const actor of actors) {
      if (!isRecord(actor)) continue;
      if (actor.parent_actor_id == null) {
        rootSessionCount += 1;
      }
      if (actor.fork_source != null) {
        hasForkedSession = true;
      }
      const ws = extractActorWorkspace(actor);
      if (ws) workspaces.add(ws);
    }
    return {
      rootSessionCount,
      distinctWorkspaceCount: workspaces.size,
      hasForkedSession,
    };
  } catch {
    return { rootSessionCount: 0, distinctWorkspaceCount: 0, hasForkedSession: false };
  }
}

async function probeMcp(
  config: SetupGuideConfigProbe | undefined,
  remoteMcp: RemoteMcpPort | undefined,
): Promise<{
  mcpServerCount: number;
  mcpToolCount: number;
  remoteMcpAccountCount: number;
}> {
  let mcpServerCount = 0;
  let mcpToolCount = 0;
  let remoteMcpAccountCount = 0;

  const [mcpResult, remoteResult] = await Promise.all([
    config && typeof config.mcp === "function"
      ? config.mcp().catch(() => [] as McpInventory[])
      : Promise.resolve([] as McpInventory[]),
    remoteMcp && typeof remoteMcp.list === "function"
      ? remoteMcp.list().catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  if (Array.isArray(mcpResult)) {
    for (const server of mcpResult) {
      if (!isRecord(server)) continue;
      const active = server.mounted === true || server.enabled === true;
      if (active) {
        mcpServerCount += 1;
        if (Array.isArray(server.toolNames)) {
          mcpToolCount += server.toolNames.length;
        }
      }
    }
  }

  if (isRecord(remoteResult) && Array.isArray(remoteResult.accounts)) {
    remoteMcpAccountCount = remoteResult.accounts.length;
  }

  return { mcpServerCount, mcpToolCount, remoteMcpAccountCount };
}

async function probeSkills(
  loadSkillInventory: (() => Promise<PluginSkill[]>) | undefined,
): Promise<{
  personalSkillCount: number;
  totalSkillCount: number;
}> {
  if (typeof loadSkillInventory !== "function") {
    return { personalSkillCount: 0, totalSkillCount: 0 };
  }
  try {
    const skills: unknown = await loadSkillInventory();
    if (!Array.isArray(skills)) return { personalSkillCount: 0, totalSkillCount: 0 };
    let personalSkillCount = 0;
    for (const skill of skills) {
      if (isRecord(skill) && skill.local === true) {
        personalSkillCount += 1;
      }
    }
    return {
      personalSkillCount,
      totalSkillCount: skills.length,
    };
  } catch {
    return { personalSkillCount: 0, totalSkillCount: 0 };
  }
}

export interface UseSetupGuideProgressOptions {
  connection: Connected | undefined;
  connecting: boolean;
  config: SetupGuideConfigProbe | undefined;
  remoteMcp: RemoteMcpPort | undefined;
  loadSkillInventory: (() => Promise<PluginSkill[]>) | undefined;
  plugins: readonly PluginItem[];
  discovered: readonly PluginItem[];
  activeSessionId?: string;
  route: string | null;
  modelRevision: number;
  refreshPlugins: number;
  settingsOpen: boolean;
  activeSurfaceOpen: boolean;
  sidebarDismissed: boolean;
  interactions: SetupGuideInteractionState;
}

export function useSetupGuideProgress(options: UseSetupGuideProgressOptions): {
  progress: SetupGuideProgress;
  refresh(): void;
} {
  const {
    connection,
    connecting,
    config,
    remoteMcp,
    loadSkillInventory,
    plugins,
    discovered,
    activeSessionId,
    route,
    modelRevision,
    refreshPlugins,
    settingsOpen,
    activeSurfaceOpen,
    sidebarDismissed,
    interactions,
  } = options;

  const [probe, setProbe] = useState<ProbeSnapshot>(() => EMPTY_PROBE(undefined, false));
  const [checking, setChecking] = useState(false);
  const [manualTick, setManualTick] = useState(0);
  const probeSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const runProbe = useCallback(() => {
    if (!connection) {
      probeSeqRef.current += 1;
      setChecking(false);
      return;
    }
    const seq = ++probeSeqRef.current;
    const targetConnection = connection;
    setChecking(true);
    void Promise.all([
      probeModels(config),
      probeSessions(targetConnection),
      probeMcp(config, remoteMcp),
      probeSkills(loadSkillInventory),
    ]).then(([models, sessions, mcp, skills]) => {
      if (!aliveRef.current || seq !== probeSeqRef.current) return;
      setProbe({
        forConnection: targetConnection,
        ready: true,
        ...models,
        ...sessions,
        ...mcp,
        ...skills,
      });
      setChecking(false);
    });
  }, [connection, config, remoteMcp, loadSkillInventory]);

  // Re-probe whenever key host state changes (connection, models, plugins, route, session, settings toggle, manual recheck).
  useEffect(() => {
    runProbe();
  }, [runProbe, route, activeSessionId, modelRevision, refreshPlugins, settingsOpen, activeSurfaceOpen, manualTick]);

  // Re-probe when the window regains focus or becomes visible again.
  useEffect(() => {
    if (!connection) return;
    const onFocus = () => runProbe();
    const onVisibility = () => {
      if (!document.hidden) runProbe();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [connection, runProbe]);

  const installedPluginCount = useMemo(
    () => discovered.filter((plugin) => !plugin.builtin && plugin.id !== RAW_ROUTE).length,
    [discovered],
  );
  const enabledWorkbenchCount = useMemo(
    () => plugins.filter((plugin) => plugin.enabled && Boolean(plugin.view)).length,
    [plugins],
  );

  const probeMatches = connection !== undefined && probe.forConnection === connection && probe.ready;
  const ready = connection ? probeMatches : !connecting;

  const facts = useMemo<SetupGuideFacts>(() => {
    if (!connection) {
      return emptySetupGuideFacts({
        connected: false,
        activeSessionId,
        installedPluginCount,
        enabledWorkbenchCount,
      });
    }
    const base = probeMatches ? probe : EMPTY_PROBE(connection, false);
    return emptySetupGuideFacts({
      connected: true,
      connectionMode: connection.mode,
      connectionAddress: connection.address,
      accountCount: base.accountCount,
      profileCount: base.profileCount,
      modelCount: base.modelCount,
      rootSessionCount: base.rootSessionCount,
      distinctWorkspaceCount: base.distinctWorkspaceCount,
      hasForkedSession: base.hasForkedSession,
      activeSessionId,
      mcpServerCount: base.mcpServerCount,
      mcpToolCount: base.mcpToolCount,
      remoteMcpAccountCount: base.remoteMcpAccountCount,
      personalSkillCount: base.personalSkillCount,
      totalSkillCount: base.totalSkillCount,
      installedPluginCount,
      enabledWorkbenchCount,
    });
  }, [connection, probe, probeMatches, activeSessionId, installedPluginCount, enabledWorkbenchCount]);

  const progress = useMemo<SetupGuideProgress>(
    () => evaluateSetupGuideProgress({ ready, checking, facts, interactions }),
    [ready, checking, facts, interactions],
  );

  // Gentle background polling only when connected and either a guide surface is open or the sidebar entry is active.
  useEffect(() => {
    if (!connection) return;
    if (!activeSurfaceOpen && (progress.complete || sidebarDismissed)) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) runProbe();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [connection, activeSurfaceOpen, progress.complete, sidebarDismissed, runProbe]);

  const refresh = useCallback(() => {
    setManualTick((value) => value + 1);
  }, []);

  return { progress, refresh };
}

import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import type { PluginManifest } from "../manifest.js";
import type { DiscoveredPlugin } from "../plan.js";
import type { SessionPresentation, SessionProjection } from "../session.js";
import { loadTrustedModule } from "./loader.js";
import { resolvePluginEntryPath } from "./fs-discovery.js";

/**
 * Host-side session codec supplied by an agent's trusted client module.
 * Mirrors the wire shapes a host needs to submit a turn and detect its end
 * without importing the agent package.
 */
export interface AgentTurnCompletion {
  readonly kind: "assistant" | "note";
  readonly data?: {
    readonly sourceCallId?: string;
    readonly turnId?: string | null;
    readonly stopReason?: string;
    readonly content?: ReadonlyArray<{ type: string; text?: string }>;
  };
  readonly reason?: string;
  readonly message?: string;
}

export interface AgentSubmittedTurn {
  readonly turnId: string;
  readonly status: string;
  readonly assistant?: AgentTurnCompletion;
  readonly note?: AgentTurnCompletion;
}

export interface AgentSessionCodec {
  encodeInput(text: string, options?: Record<string, unknown>): JsonValue;
  turnCompletion(entry: StateEntryRecord): AgentTurnCompletion | undefined;
  submittedTurn(entries: readonly StateEntryRecord[], channelSeq: number): AgentSubmittedTurn | undefined;
}

export interface AgentClientModule {
  readonly presentation: SessionPresentation<SessionProjection>;
  readonly codec: AgentSessionCodec;
}

export interface LoadAgentClientModulesResult {
  /** Keyed by the agent's declared protocol id. */
  readonly byProtocol: ReadonlyMap<string, AgentClientModule>;
  readonly diagnostics: ReadonlyArray<{ level: "warn" | "error"; pluginId: string; code: string; message: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresentation(value: unknown): value is SessionPresentation<SessionProjection> {
  return isRecord(value) && typeof value.initialize === "function" && typeof value.reduce === "function";
}

function isCodec(value: unknown): value is AgentSessionCodec {
  return isRecord(value)
    && typeof value.encodeInput === "function"
    && typeof value.turnCompletion === "function"
    && typeof value.submittedTurn === "function";
}

function pickExport(mod: Record<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) {
    if (mod[name] !== undefined) return mod[name];
  }
  return undefined;
}

/**
 * Loads `agent.client` modules for active plugins that declare one.
 *
 * An agent's presentation and codec are agent-owned behaviour, so the host
 * loads them through the same integrity-checked trusted-module path as
 * `contributes.tui` instead of importing the agent package itself. Agents that
 * declare no client module simply have no host-side projection; the host falls
 * back to its raw projection for those protocols.
 */
export async function loadAgentClientModules(
  plugins: readonly DiscoveredPlugin[],
  activePluginIds: ReadonlySet<string>,
): Promise<LoadAgentClientModulesResult> {
  const byProtocol = new Map<string, AgentClientModule>();
  const diagnostics: LoadAgentClientModulesResult["diagnostics"][number][] = [];

  for (const { manifest, pluginDir } of plugins) {
    const client = manifest.agent?.client;
    const protocolId = manifest.agent?.protocol.id;
    if (!client || !protocolId) continue;
    if (!activePluginIds.has(manifest.id)) continue;
    if (byProtocol.has(protocolId)) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        code: "AGENT_CLIENT_PROTOCOL_CONFLICT",
        message: `Protocol "${protocolId}" already has a host client module; skipped "${manifest.id}".`,
      });
      continue;
    }

    const entry = resolvePluginEntryPath(pluginDir, client.entry);
    if (!entry) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        code: "AGENT_CLIENT_ENTRY_UNRESOLVED",
        message: `Agent client module "${client.entry}" for "${manifest.id}" is missing or escapes the plugin directory.`,
      });
      continue;
    }

    let mod: Record<string, unknown>;
    try {
      mod = await loadTrustedModule(entry);
    } catch (error) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        code: "AGENT_CLIENT_LOAD_FAILED",
        message: `Failed to load agent client module for "${manifest.id}": ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    const presentation = pickExport(mod, ["presentation", "agentPresentation", "default"]);
    const codec = pickExport(mod, ["codec", "agentCodec"]);
    if (!isPresentation(presentation) || !isCodec(codec)) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        code: "AGENT_CLIENT_INVALID_EXPORTS",
        message: `Agent client module for "${manifest.id}" must export a "presentation" and a "codec".`,
      });
      continue;
    }

    byProtocol.set(protocolId, { presentation, codec });
  }

  return { byProtocol, diagnostics };
}

/** Collects `contributes.agentCommands` from every active agent plugin. */
export function collectAgentCommands(
  plugins: readonly DiscoveredPlugin[],
  activePluginIds: ReadonlySet<string>,
): { commands: ReadonlyArray<{ pluginId: string; protocolId: string; descriptor: NonNullable<NonNullable<PluginManifest["contributes"]>["agentCommands"]>[number] }>; diagnostics: LoadAgentClientModulesResult["diagnostics"][number][] } {
  const commands: Array<{
    pluginId: string;
    protocolId: string;
    descriptor: NonNullable<NonNullable<PluginManifest["contributes"]>["agentCommands"]>[number];
  }> = [];
  const diagnostics: LoadAgentClientModulesResult["diagnostics"][number][] = [];
  const seen = new Set<string>();

  for (const { manifest } of plugins) {
    const protocolId = manifest.agent?.protocol.id;
    const declared = manifest.contributes?.agentCommands ?? [];
    if (declared.length === 0 || !protocolId) continue;
    if (!activePluginIds.has(manifest.id)) continue;
    for (const descriptor of declared) {
      const key = `${protocolId}/${descriptor.name}`;
      if (seen.has(key)) {
        diagnostics.push({
          level: "warn",
          pluginId: manifest.id,
          code: "AGENT_COMMAND_NAME_CONFLICT",
          message: `Agent command "/${descriptor.name}" from "${manifest.id}" is already contributed by another plugin.`,
        });
        continue;
      }
      seen.add(key);
      commands.push({ pluginId: manifest.id, protocolId, descriptor });
    }
  }

  return { commands, diagnostics };
}

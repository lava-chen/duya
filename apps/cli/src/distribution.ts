import { codingPresentation, encodeCodingInput, readSubmittedTurn, readTurnCompletion } from "@duya/agent-coding/presentation";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codingAgentManifest, resolveCodingAgentHarness } from "@duya/agent-coding/registration";
import {
  buildCodingGrants,
  codingGrantPolicyChanges,
  codingPermissionCommand,
  type CodingPermissionMode,
} from "@duya/agent-coding/permissions";
import type { HarnessCommandRegistration, LocalHostHandle } from "@duya/client/host";
import type { AgentCommandDescriptor } from "@duya/agent-coding/presentation";
import type { GrantSpec } from "@duya/protocol";
import type { TuiAgentClientAction } from "./tui/extensions/types.js";
import pkg from "../package.json" with { type: "json" };

const require = createRequire(import.meta.url);
const CLI_PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

interface CliDistributionManifest {
  readonly duya?: {
    readonly bundledPlugins?: ReadonlyArray<string>;
  };
}

/**
 * Resolves bundled plugin directories from:
 * 1. `DUYA_BUNDLED_PLUGINS_DIR` env override (empty string disables bundled plugins),
 * 2. `<cliRoot>/bundled-plugins` (standalone packaged layout), and
 * 3. `package.json` `duya.bundledPlugins` package names resolved via Node module resolution.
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

export interface CliDistributionContext {
  readonly defaultTuiExtension: typeof loadBundledAgentTuiExtension;
  readonly presentation: typeof codingPresentation;
  readonly codec: { encodeInput: typeof encodeCodingInput; turnCompletion: typeof readTurnCompletion; submittedTurn: typeof readSubmittedTurn };
  readonly bundledPluginDirs: ReadonlyArray<string>;
  readonly harnesses: HarnessCommandRegistration[];
  readonly grants: GrantSpec[];
  readonly agentClientCommands: ReadonlyArray<AgentCommandDescriptor>;
  readonly defaultHarnessName: string;
  readonly defaultProtocol: string;
  readonly defaultTraits: ReadonlyArray<string>;
}

export function resolveCliDistribution(
  permissionMode: CodingPermissionMode = "ask",
  options: { enableMcpInstall?: boolean } = {},
): CliDistributionContext {
  const defaultHarness = resolveCodingAgentHarness({ enableMcpInstall: options.enableMcpInstall });
  return {
    defaultTuiExtension: loadBundledAgentTuiExtension,
    presentation: codingPresentation,
    codec: { encodeInput: encodeCodingInput, turnCompletion: readTurnCompletion, submittedTurn: readSubmittedTurn },
    bundledPluginDirs: resolveBundledPluginDirs(),
    harnesses: [defaultHarness],
    grants: buildCodingGrants(permissionMode),
    agentClientCommands: [codingPermissionCommand],
    defaultHarnessName: defaultHarness.name,
    defaultProtocol: codingAgentManifest.protocol.id,
    defaultTraits: codingAgentManifest.protocol.traits ?? [],
  };
}

export async function loadBundledAgentTuiExtension() {
  const { createCodingTuiExtension } = await import("@duya/agent-coding/tui-extension");
  return createCodingTuiExtension();
}

export function bindCliAgentClientAction(host: LocalHostHandle): TuiAgentClientAction {
  return async (action, session, argument) => {
    if (action !== codingPermissionCommand.clientAction ||
      session.store.getSnapshot().protocol !== codingAgentManifest.protocol.id) {
      throw new Error("This Agent client action is unavailable");
    }
    if (argument !== "ask" && argument !== "auto-approve") {
      throw new Error("Usage: /permission <ask|auto-approve>");
    }
    if (session.environment?.environment.kind === "managed_container") {
      throw new Error("Auto sessions keep isolated workspace operations automatic and require separate approval for host operations.");
    }
    const { grants } = await host.client.resources.grants(session.actorId);
    await host.client.resources.setGrantPolicies(session.actorId, codingGrantPolicyChanges(grants, argument));
    return `Permissions set to ${argument}`;
  };
}

import {
  connectHarness,
  type ConnectHarnessOptions,
  type HarnessConnection,
} from "@duya-ai/harness-sdk";
import type {
  AgentDefinition,
  SetupContext,
} from "../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";
import { createResourceDiscoveryClient, createVirtualFsClient } from "@duya-ai/harness-sdk";
import { runHarnessShell } from "./shell.js";

export interface RunAgentOptions {
  connectOverrides?: ConnectHarnessOptions;
  config?: Record<string, unknown>;
  /** Optional pre-connected kernel handle (primarily for testing). */
  kernel?: HarnessConnection;
}

function buildSetupConfig(
  boot: unknown,
  overrideConfig?: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};

  const envJson = process.env.DUYA_AGENT_CONFIG;
  if (envJson) {
    try {
      const parsed = JSON.parse(envJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        Object.assign(merged, parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed DUYA_AGENT_CONFIG env and fall back to defaults.
    }
  }

  if (process.env.DUYA_MODEL_PROFILE && merged.modelProfile === undefined) {
    merged.modelProfile = process.env.DUYA_MODEL_PROFILE;
  }

  if (boot && typeof boot === "object") {
    const bootMeta = (boot as { metadata?: unknown }).metadata;
    if (bootMeta && typeof bootMeta === "object" && !Array.isArray(bootMeta)) {
      Object.assign(merged, bootMeta as Record<string, unknown>);
    }
  }

  if (overrideConfig) {
    Object.assign(merged, overrideConfig);
  }

  return merged;
}

/**
 * Unified sandbox-safe entrypoint for all Duya harnesses (`hello -> bootstrap -> setup -> loop`).
 * Official built-in agents and third-party agents use this exact entry API.
 */
export async function runAgent<TControl extends CommonControlState>(
  setup: (ctx: SetupContext<TControl>) => Promise<AgentDefinition<TControl>>,
  options: RunAgentOptions = {},
): Promise<void> {
  const kernel = options.kernel ?? (await connectHarness(options.connectOverrides));
  const boot = await kernel.bootstrap();
  const fs = createVirtualFsClient(kernel);
  const resources = createResourceDiscoveryClient(kernel);

  const initialState =
    boot.checkpoint?.control_state &&
    typeof boot.checkpoint.control_state === "object" &&
    !Array.isArray(boot.checkpoint.control_state)
      ? (boot.checkpoint.control_state as unknown as TControl)
      : null;

  const ctx: SetupContext<TControl> = {
    actorId: kernel.actorId,
    config: buildSetupConfig(boot, options.config),
    fs,
    resources,
    mounts: boot.mounts,
    startupGrants: boot.grants,
    workspace: boot.workspace ?? null,
    initialState,
  };

  const def = await setup(ctx);
  await runHarnessShell(kernel, def.strategy, {
    idleTimeoutMs: def.idleParkMs,
    boot,
    config: ctx.config,
    extensions: def.extensions,
    commands: [...(def.commands ?? []), ...(def.extensions ?? []).flatMap((ext) => ext.commands ?? [])],
    fs,
    resources,
  });
}

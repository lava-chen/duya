import type { ClientActivationPlan } from "@duya/plugin";
import type { TerminalCapabilities } from "../engine/terminal/capabilities.js";
import { createBuiltinTuiExtensions } from "../extensions/builtin/index.js";
import type {
  ImageRendererRegistration,
  TuiExtension,
  TuiShellRegistration,
} from "../extensions/types.js";
import { TuiExtensionRegistry } from "./registry.js";

export type { ClientActivationPlan } from "@duya/plugin";

export interface ActivateTuiOptions {
  readonly plan?: Partial<ClientActivationPlan>;
  readonly extraExtensions?: ReadonlyArray<TuiExtension>;
  readonly capabilities: TerminalCapabilities;
  readonly includeBuiltins?: boolean;
}

export interface ActivatedTui {
  readonly plan: ClientActivationPlan;
  readonly registry: TuiExtensionRegistry;
  readonly shell: TuiShellRegistration | null;
  readonly imageRenderer: ImageRendererRegistration | null;
  readonly markdownBinding?: string;
}

export const DEFAULT_TUI_SHELL_ID = "builtin.session";

/**
 * Two-phase TUI activation:
 * - Phase A: constructs the registry and loads built-in + user extensions.
 * - Phase B: resolves singleton shell & service-slot bindings from `ClientActivationPlan`.
 */
export function activateTui(options: ActivateTuiOptions): ActivatedTui {
  const plan: ClientActivationPlan = {
    target: "tui",
    ...options.plan,
    activeShell:
      options.plan?.activeShell ??
      options.plan?.bindings?.shell ??
      DEFAULT_TUI_SHELL_ID,
  };

  // Phase A: collect extension registrations in deterministic order.
  const registry = new TuiExtensionRegistry();
  const extensions: TuiExtension[] = [
    ...(options.includeBuiltins === false ? [] : createBuiltinTuiExtensions(() => registry)),
    ...(options.extraExtensions ?? []),
  ];
  registry.registerExtensions(extensions);

  // Phase B: resolve active shell and pluggable service bindings.
  const shell = registry.resolveShell(plan.activeShell);
  const imageRenderer = registry.resolveImageRenderer(
    options.capabilities,
    plan.bindings?.image,
  );

  return {
    plan,
    registry,
    shell,
    imageRenderer,
    markdownBinding: plan.bindings?.markdown,
  };
}

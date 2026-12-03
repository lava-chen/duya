import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { CreateSessionInput, SessionProjection, SessionSummary } from "@duya/client";
import {
  parseClientActivationPayload,
  type ClientActivationPayload,
  type ClientActivationPlan,
  type ThemeTokensFile,
} from "@duya/plugin";
import type { JsonValue } from "@duya/protocol";
import { createBuiltinUiExtensions } from "../extensions/builtin/index";
import type {
  UiExtension,
  UiMarkdownService,
  UiShellRegistration,
  UiThemeMode,
  UiThemeOverride,
} from "../extensions/types";
import { createSandboxPanelExtension } from "../sandbox/SandboxIframeHost";
import { applyUiThemeVariables, UiExtensionRegistry } from "./registry";
import type { UiSessionHub } from "./session-hub";
import { UiLocaleProvider } from "./locale";

export type { ClientActivationPlan } from "@duya/plugin";

export const DEFAULT_UI_SHELL_ID = "builtin.workspace";

export interface ResolvedUiThemeTokens {
  readonly pluginId: string;
  readonly themeId?: string;
  readonly tokens: ThemeTokensFile;
}

export interface ResolvedSandboxPlugin {
  readonly pluginId: string;
  readonly title?: string;
  readonly html: string;
  readonly pageId?: string;
}

export interface ActivateUiOptions {
  readonly plan?: Partial<ClientActivationPlan>;
  readonly extraExtensions?: ReadonlyArray<UiExtension>;
  readonly resolvedThemes?: ReadonlyArray<ResolvedUiThemeTokens>;
  readonly sandboxPlugins?: ReadonlyArray<ResolvedSandboxPlugin>;
  readonly onSandboxRespondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => void;
  readonly includeBuiltins?: boolean;
}

export interface ActivatedUi {
  readonly plan: ClientActivationPlan;
  readonly registry: UiExtensionRegistry;
  readonly shell: UiShellRegistration | null;
  readonly markdown: UiMarkdownService;
  readonly markdownBinding?: string;
  readonly themeBinding?: string;
  getThemeCssVariables(mode: UiThemeMode): Record<string, string>;
}

function normalizeCssVarName(rawKey: string): string | null {
  if (!rawKey || /[\s;{}\n\r]/.test(rawKey)) return null;
  return rawKey.startsWith("--") ? rawKey : `--${rawKey}`;
}

function isSafeCssValue(rawVal: string | number): string | null {
  if (typeof rawVal !== "string") return null;
  const trimmed = rawVal.trim();
  if (!trimmed || /[;{}\n\r]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Converts a declarative `ThemeTokensFile` JSON object into scoped
 * `:root` CSS custom properties (`common`, `light.*`, `dark.*`).
 */
export function parseDeclarativeUiTheme(tokens: ThemeTokensFile): UiThemeOverride {
  const common: Record<string, string> = {};
  const light: Record<string, string> = {};
  const dark: Record<string, string> = {};

  for (const [key, value] of Object.entries(tokens)) {
    const safeVal = isSafeCssValue(value);
    if (!safeVal) continue;
    if (key.startsWith("light.")) {
      const cssKey = normalizeCssVarName(key.slice("light.".length));
      if (cssKey) light[cssKey] = safeVal;
    } else if (key.startsWith("dark.")) {
      const cssKey = normalizeCssVarName(key.slice("dark.".length));
      if (cssKey) dark[cssKey] = safeVal;
    } else {
      const cssKey = normalizeCssVarName(key);
      if (cssKey) common[cssKey] = safeVal;
    }
  }

  return { common, light, dark };
}

/**
 * Two-phase UI activation driven by `ClientActivationPlan`:
 * - Phase A: constructs `UiExtensionRegistry`, registers built-ins, declarative themes, and loaded extensions.
 * - Phase B: resolves singleton shell, markdown service slot, and active CSS theme variables.
 */
export function activateUi(options: ActivateUiOptions): ActivatedUi {
  const plan: ClientActivationPlan = {
    target: options.plan?.target === "web" ? "web" : "desktop",
    ...options.plan,
    activeShell:
      options.plan?.activeShell ??
      options.plan?.bindings?.shell ??
      DEFAULT_UI_SHELL_ID,
  };

  const registry = new UiExtensionRegistry();
  const themeBinding = plan.bindings?.theme;
  const themeExtensions: UiExtension[] = (options.resolvedThemes ?? [])
    .filter(
      (entry) =>
        !themeBinding ||
        entry.themeId === themeBinding ||
        entry.pluginId === themeBinding,
    )
    .map((entry) => {
      const themeOverride = parseDeclarativeUiTheme(entry.tokens);
      return {
        name: `${entry.pluginId}:theme:${entry.themeId ?? "default"}`,
        order: 50,
        theme: themeOverride,
        register(api) {
          api.registerTheme(themeOverride);
        },
      };
    });

  const sandboxExtensions: UiExtension[] = (options.sandboxPlugins ?? []).map((plugin) =>
    createSandboxPanelExtension({
      pluginId: plugin.pluginId,
      title: plugin.title,
      html: plugin.html,
      pageId: plugin.pageId,
      onRespondInteraction: options.onSandboxRespondInteraction,
    }),
  );

  const extensions: UiExtension[] = [
    ...(options.includeBuiltins === false ? [] : createBuiltinUiExtensions()),
    ...themeExtensions,
    ...sandboxExtensions,
    ...(options.extraExtensions ?? []),
  ];
  registry.registerExtensions(extensions);

  const shell = registry.resolveShell(plan.activeShell);
  const markdown = registry.resolveMarkdownService(plan.bindings?.markdown);

  return {
    plan,
    registry,
    shell,
    markdown,
    markdownBinding: plan.bindings?.markdown,
    themeBinding,
    getThemeCssVariables: (mode) => registry.getThemeCssVariables(mode),
  };
}

const UiExtensionContext = createContext<ActivatedUi | null>(null);

export function useUiExtensionContext(): ActivatedUi | null {
  return useContext(UiExtensionContext);
}

export interface UiExtensionProviderProps {
  readonly activated: ActivatedUi;
  readonly theme?: UiThemeMode;
  readonly targetElement?: HTMLElement | null;
  readonly locale?: string;
  readonly children: ReactNode;
}

export function UiExtensionProvider({
  activated,
  theme = "dark",
  targetElement,
  locale = "en",
  children,
}: UiExtensionProviderProps) {
  useEffect(() => {
    const el =
      targetElement ??
      (typeof document !== "undefined" ? document.documentElement : null);
    const vars = activated.getThemeCssVariables(theme);
    return applyUiThemeVariables(el, vars);
  }, [activated, theme, targetElement]);

  return (
    <UiExtensionContext.Provider value={activated}>
      <UiLocaleProvider locale={locale}>{children}</UiLocaleProvider>
    </UiExtensionContext.Provider>
  );
}

export interface UiSessionTimelineProps {
  readonly projection: SessionProjection;
  readonly activated?: ActivatedUi;
  readonly theme?: UiThemeMode;
  readonly rawMode?: boolean;
  readonly respondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => Promise<void> | void;
}

/**
 * Protocol-agnostic session timeline + widget + interaction renderer powered by
 * `UiExtensionRegistry` (Trait-First matching across `duya.conversation/v1`,
 * `duya.interaction/v1`, `duya.artifacts/v1`, and specialized protocols).
 */
export function UiSessionTimeline({
  projection,
  activated: propActivated,
  theme = "dark",
  rawMode = false,
  respondInteraction,
}: UiSessionTimelineProps) {
  const ctxActivated = useUiExtensionContext();
  const fallbackActivated = useMemo(
    () => (propActivated || ctxActivated ? null : activateUi({})),
    [propActivated, ctxActivated],
  );
  const active = propActivated ?? ctxActivated ?? fallbackActivated!;

  const renderCtx = useMemo(
    () =>
      active.registry.createContext({
        theme,
        rawMode,
        protocol: projection.protocol,
        traits: projection.traits,
        markdown: active.markdown,
        respondInteraction,
      }),
    [active, theme, rawMode, projection.protocol, projection.traits, respondInteraction],
  );

  const aboveWidgets: ReactNode[] = [];
  const belowWidgets: ReactNode[] = [];
  for (const [key, payload] of Object.entries(projection.widgetsByKey ?? {})) {
    const node = active.registry.resolveWidgetNode(key, payload, renderCtx);
    if (node === null || node === undefined) continue;
    if (payload.placement === "belowEditor") belowWidgets.push(node);
    else aboveWidgets.push(node);
  }

  return (
    <div data-duya-timeline={projection.actorId} className="space-y-3">
      {projection.entries.map((entry) =>
        active.registry.resolveEntryNode(entry, renderCtx),
      )}
      {Object.values(projection.ephemeralByCallId).map((eph) =>
        active.registry.resolveEphemeralNode(eph, renderCtx),
      )}
      {aboveWidgets}
      {projection.pendingInteraction
        ? active.registry.resolveInteractionNode(projection.pendingInteraction, renderCtx)
        : null}
      {belowWidgets}
    </div>
  );
}

export interface UiShellHostProps {
  readonly activated?: ActivatedUi;
  readonly hub?: UiSessionHub;
  readonly projection?: SessionProjection | null;
  readonly sessions?: ReadonlyArray<SessionSummary>;
  readonly theme?: UiThemeMode;
  readonly rawMode?: boolean;
  readonly defaultSessionInput?: CreateSessionInput;
  readonly onCreateSession?: (prompt?: string) => Promise<void> | void;
  readonly onSend?: (text: string) => Promise<void> | void;
  readonly onSteer?: (text: string) => Promise<void> | void;
  readonly onCancel?: () => Promise<void> | void;
  readonly onRespondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => Promise<void> | void;
}

const EMPTY_HUB_SNAPSHOT = {
  activeActorId: null,
  activeProjection: null,
  summaries: [] as ReadonlyArray<SessionSummary>,
};

/**
 * Hosts the active `UiShellRegistration` resolved from `ClientActivationPlan`,
 * wiring either a live `UiSessionHub` or controlled session props.
 */
export function UiShellHost({
  activated: propActivated,
  hub,
  projection: propProjection,
  sessions: propSessions,
  theme = "dark",
  rawMode: propRawMode,
  defaultSessionInput,
  onCreateSession,
  onSend,
  onSteer,
  onCancel,
  onRespondInteraction,
}: UiShellHostProps) {
  const ctxActivated = useUiExtensionContext();
  const fallbackActivated = useMemo(
    () => (propActivated || ctxActivated ? null : activateUi({})),
    [propActivated, ctxActivated],
  );
  const active = propActivated ?? ctxActivated ?? fallbackActivated!;
  const [localRawMode, setLocalRawMode] = useState(false);
  const rawMode = propRawMode ?? localRawMode;

  const hubSnapshot = useSyncExternalStore(
    hub ? hub.subscribe : () => () => {},
    hub ? hub.getSnapshot : () => EMPTY_HUB_SNAPSHOT,
    () => EMPTY_HUB_SNAPSHOT,
  );

  const projection = propProjection !== undefined ? propProjection : hubSnapshot.activeProjection;
  const sessions = propSessions ?? hubSnapshot.summaries;
  const activeHandle = hub?.getActive() ?? null;

  const handleSend =
    onSend ??
    (activeHandle ? async (text: string) => { await activeHandle.send({ kind: "user_msg", content: [{ type: "text", text }] }); } : undefined);
  const handleSteer =
    onSteer ??
    (activeHandle ? async (text: string) => { await activeHandle.steer({ kind: "steer", content: [{ type: "text", text }] }); } : undefined);
  const handleCancel =
    onCancel ??
    (activeHandle ? async () => { await activeHandle.cancel("user_cancelled"); } : undefined);
  const handleRespondInteraction =
    onRespondInteraction ??
    (activeHandle
      ? async (id: string, value: JsonValue, cancelled?: boolean) => {
          await activeHandle.respondInteraction(id, value, cancelled);
        }
      : undefined);

  if (!active.shell) {
    return (
      <div className="p-4 text-xs text-[var(--error)]">
        No UI shell registered for activeShell={active.plan.activeShell ?? "(default)"}
      </div>
    );
  }

  return (
    <>
      {active.shell.render({
        projection,
        sessions,
        registry: active.registry,
        theme,
        rawMode,
        markdown: active.markdown,
        onSend: handleSend,
        onSteer: handleSteer,
        onCancel: handleCancel,
        onSelectSession: hub ? (actorId) => hub.openOrFocus(actorId).then(() => {}) : undefined,
        onCreateSession:
          onCreateSession ??
          (hub && defaultSessionInput
            ? () => hub.createAndFocus(defaultSessionInput).then(() => {})
            : undefined),
        onToggleRawMode: () => setLocalRawMode((v) => !v),
        onRespondInteraction: handleRespondInteraction,
      })}
    </>
  );
}

/**
 * Boots an `ActivatedUi` instance from a validated `ClientActivationPayload`
 * produced by the Web BFF or Desktop Main process.
 */
export function bootUiWorkbench(
  payload: ClientActivationPayload,
  options?: Omit<ActivateUiOptions, "plan" | "resolvedThemes" | "sandboxPlugins">,
): ActivatedUi {
  return activateUi({
    ...options,
    plan: payload.plan,
    resolvedThemes: payload.resolvedThemes,
    sandboxPlugins: payload.sandboxPlugins,
  });
}

/**
 * Fetches and schema-validates a `ClientActivationPayload` from a same-origin
 * BFF endpoint (default `/api/activation-plan`).
 */
export async function fetchActivationPayload(
  endpoint = "/api/activation-plan",
  fetchImpl: typeof fetch = fetch,
): Promise<ClientActivationPayload> {
  const response = await fetchImpl(endpoint, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch activation payload (${response.status})`);
  }
  const raw: unknown = await response.json();
  return parseClientActivationPayload(raw);
}

export interface UiWorkbenchLoaderProps
  extends Omit<UiShellHostProps, "activated"> {
  readonly loadPayload: () => Promise<ClientActivationPayload>;
  readonly activateOptions?: Omit<
    ActivateUiOptions,
    "plan" | "resolvedThemes" | "sandboxPlugins"
  >;
  readonly onReady?: () => void;
  readonly locale?: string;
  readonly fallback?: ReactNode;
}

/**
 * Progressive workbench mount that loads a `ClientActivationPayload`, activates
 * themes and sandboxed plugins, and mounts `<UiExtensionProvider>` + `<UiShellHost />`.
 */
export function UiWorkbenchLoader({
  loadPayload,
  activateOptions,
  theme = "dark",
  onReady,
  locale = "en",
  fallback,
  ...hostProps
}: UiWorkbenchLoaderProps) {
  const [activated, setActivated] = useState<ActivatedUi | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadPayload()
      .then((payload) => {
        if (cancelled) return;
        setActivated(bootUiWorkbench(payload, activateOptions));
        onReady?.();
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        onReady?.();
      });
    return () => {
      cancelled = true;
    };
  }, [loadPayload, activateOptions, onReady]);

  if (error) {
    return (
      <div className="p-4 text-xs text-[var(--error)]">
        Failed to initialize workbench: {error}
      </div>
    );
  }

  if (!activated) {
    return <>{fallback ?? null}</>;
  }

  return (
    <UiExtensionProvider activated={activated} theme={theme} locale={locale}>
      <UiShellHost activated={activated} theme={theme} {...hostProps} />
    </UiExtensionProvider>
  );
}

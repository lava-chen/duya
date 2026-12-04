import { encodeCodingInput } from "../../../presentation/index.js";
import { MessageList } from "@duya/ui/agent";
import React, {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { CreateSessionInput, SessionSummary } from "@duya/plugin/session";
import type { SessionProjection } from "../../../presentation/projection";
import type { JsonValue } from "@duya/protocol";
import { createBuiltinUiExtensions } from "../../views/index";
import type {
  UiExtension,
  UiMarkdownService,
  UiShellRegistration,
  UiThemeMode,
} from "../../extensions/types";
import { UiExtensionRegistry } from "./registry";
import type { SessionHubPort } from "@duya/plugin/session";
import { UiLocaleProvider } from "./locale";

export const DEFAULT_UI_SHELL_ID = "builtin.workspace";

export interface ActivateUiOptions {
  readonly shellId?: string;
  readonly markdownId?: string;
  readonly extraExtensions?: ReadonlyArray<UiExtension>;
  readonly includeBuiltins?: boolean;
}

export interface ActivatedUi {
  readonly registry: UiExtensionRegistry;
  readonly shell: UiShellRegistration | null;
  readonly markdown: UiMarkdownService;
}

export function activateUi(options: ActivateUiOptions): ActivatedUi {
  const registry = new UiExtensionRegistry();
  registry.registerExtensions([
    ...(options.includeBuiltins === false ? [] : createBuiltinUiExtensions()),
    ...(options.extraExtensions ?? []),
  ]);
  return {
    registry,
    shell: registry.resolveShell(options.shellId ?? DEFAULT_UI_SHELL_ID),
    markdown: registry.resolveMarkdownService(options.markdownId),
  };
}

const UiExtensionContext = createContext<ActivatedUi | null>(null);

export function useUiExtensionContext(): ActivatedUi | null {
  return useContext(UiExtensionContext);
}

export function UiExtensionProvider({ activated, locale = "en", children }: {
  readonly activated: ActivatedUi;
  readonly locale?: string;
  readonly children: ReactNode;
}) {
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
    <MessageList data-duya-timeline={projection.actorId}>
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
    </MessageList>
  );
}

export interface UiShellHostProps {
  readonly activated?: ActivatedUi;
  readonly hub?: SessionHubPort<SessionProjection>;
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
 * Hosts the active Coding shell registration,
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
    (activeHandle ? async (text: string) => { await activeHandle.send(encodeCodingInput(text)); } : undefined);
  const handleSteer =
    onSteer ??
    (activeHandle ? async (text: string) => { await activeHandle.steer(encodeCodingInput(text, { steer: true })); } : undefined);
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
        No Coding workbench shell registered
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

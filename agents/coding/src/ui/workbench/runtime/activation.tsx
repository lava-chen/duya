import { subscribeStreamFrames } from "./stream-frames";
import { SessionBranchProvider } from "./session-branch";
import { isCodingModelContextEntryKind } from "../../../protocol.js";
import { readSubagentReportView, subagentTimelineEntries } from "../../../presentation/subagents.js";
import { SubagentTaskCard } from "../../subagent-task-card";
import { setCodingRawConversation, useCodingRawConversation } from "../../coding-settings";
import type { MentionBinding } from "@duya/plugin/session";
import { CodingAttachments, uploadCodingAttachments, type CodingAttachmentDraft } from "../../coding-attachments";
import { ComposerCard, type HostSidebar } from "@duya/ui";
import { encodeCodingInput, selectSessionModelProfile, sendAgentCommand, setSessionReasoningEffort } from "../../../presentation/index.js";
import { MessageList } from "@duya/ui/agent";
import { CODING_PROTOCOL_ID } from "../../../protocol.js";
import { ArtifactReferenceItem, ArtifactReader } from "../../artifact-reference";
import { artifactReference, isArtifactEntry, parseArtifactReference } from "../../../protocol.js";
import { markdownWorkspaceFile } from "../workspace-file-path";
import { appendStreamingTools, applyMcpEffectTargets, CodingToolGroup, groupCodingTools, unresolvedMcpEffects } from "./tool-groups";
import React, {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { CreateSessionInput, ReadMcpCallTargets, SessionMcpTarget, SessionSummary } from "@duya/plugin/session";
import { codingSessionActivity, type SessionProjection } from "../../../presentation/projection";
import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import { createBuiltinUiExtensions } from "../../views/index";
import type {
  UiExtension,
  UiHostAction,
  UiMarkdownService,
  ReadSession,
  UiShellRegistration,
  UiThemeMode,
} from "../../extensions/types";
import { UiExtensionRegistry } from "./registry";
import type { SessionHubPort } from "@duya/plugin/session";
import { UiLocaleProvider, useUiLocale } from "./locale";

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

function renderPendingInteraction(active: ActivatedUi, interaction: SessionProjection["pendingInteraction"], ctx: ReturnType<ActivatedUi["registry"]["createContext"]>, docked = false) {
  if (!interaction) return null;
  const node = active.registry.resolveInteractionNode(interaction, ctx);
  if (node == null) return null;
  const Wrapper = docked ? ComposerCard : "div";
  return <Wrapper key={interaction.id} data-duya-pending-target={`question:${interaction.id}`} tabIndex={-1}>{node}</Wrapper>;
}

export function UiComposerInteractions({ projection, activated: propActivated, theme = "dark", rawMode = false, respondInteraction }:
  Pick<UiSessionTimelineProps, "projection" | "activated" | "theme" | "rawMode" | "respondInteraction">) {
  const ctxActivated = useUiExtensionContext();
  const active = useMemo(() => propActivated ?? ctxActivated ?? activateUi({}), [propActivated, ctxActivated]);
  const ctx = useMemo(() => active.registry.createContext({
    theme, rawMode, protocol: projection.protocol, traits: projection.traits, markdown: active.markdown, respondInteraction,
  }), [active, theme, rawMode, projection.protocol, projection.traits, respondInteraction]);
  return <>
    {renderPendingInteraction(active, projection.pendingInteraction, ctx, true)}
    {projection.backgroundInteraction?.id !== projection.pendingInteraction?.id &&
      renderPendingInteraction(active, projection.backgroundInteraction, ctx, true)}
  </>;
}

export interface UiSessionTimelineProps {
  readonly readMcpCallTargets?: ReadMcpCallTargets;
  readonly interactionsInComposer?: boolean;
  readonly workspace?: string | null;
  readonly openFile?: (path: string, line?: number) => void;
  readonly openSubagent?: (actorId: string) => void;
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

type DurableTimelineSegment =
  | { kind: "entry"; entry: StateEntryRecord; key: string; reasoning?: boolean }
  | { kind: "tools"; key: string; rows: ComponentProps<typeof CodingToolGroup>["rows"] };

interface MemoTimelineSegmentProps {
  readonly segment: DurableTimelineSegment;
  readonly renderEntry: (entry: StateEntryRecord) => ReactNode;
  readonly renderCtx: ReturnType<ActivatedUi["registry"]["createContext"]>;
  readonly zh: boolean;
  readonly workspace?: string | null;
  readonly openFile?: (path: string, line?: number) => void;
  readonly openSubagent?: (actorId: string) => void;
  readonly inlineTodo?: ReactNode;
}

// Keep historical messages and tool groups from re-rendering while only the active streaming tail updates.
const MemoTimelineSegment = memo(function TimelineSegmentView({
  segment,
  renderEntry,
  renderCtx,
  zh,
  workspace,
  openFile,
  openSubagent,
  inlineTodo,
}: MemoTimelineSegmentProps) {
  if (segment.kind === "entry") return <>{renderEntry(segment.entry)}</>;
  return (
    <>
      {inlineTodo}
      <CodingToolGroup
        rows={segment.rows}
        zh={zh}
        ctx={renderCtx}
        workspace={workspace}
        openFile={openFile}
        openSubagent={openSubagent}
      />
    </>
  );
});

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
  workspace,
  openFile,
  openSubagent,
  interactionsInComposer = false,
  readMcpCallTargets,
}: UiSessionTimelineProps) {
  const ctxActivated = useUiExtensionContext();
  const fallbackActivated = useMemo(
    () => (propActivated || ctxActivated ? null : activateUi({})),
    [propActivated, ctxActivated],
  );
  const active = propActivated ?? ctxActivated ?? fallbackActivated!;
  const zh = useUiLocale().toLowerCase().startsWith("zh");

  const reader = useContext(ArtifactReader);
  const artifactEntries = useMemo(() => {
    const items = new Map<string, string>();
    for (const entry of projection.entries) {
      if (entry.actor_id !== projection.actorId || entry.kind !== "artifacts.item" || !isArtifactEntry(entry.data)) continue;
      if (entry.data.artifactKind !== "file" || !entry.data.path || entry.data.artifactId !== "file:" + entry.data.path) continue;
      const reference = artifactReference(entry.data.path);
      if (parseArtifactReference(reference)) items.set(reference, entry.entry_id);
    }
    return items;
  }, [projection.actorId, projection.entries]);
  const renderCtx = useMemo(
    () =>
      active.registry.createContext({
        theme,
        rawMode,
        protocol: projection.protocol,
        traits: projection.traits,
        markdown: {
          ...active.markdown,
          render: props => active.markdown.render({
            ...props,
            renderArtifact: props.allowArtifacts && !props.streaming ? (href, label, inlineImage, standalone) => {
              const path = parseArtifactReference(href);
              const entryId = artifactEntries.get(href);
              if (!path || !entryId || !reader) return <span title={zh ? "没有可访问的会话产物" : "No accessible session artifact"}>{label || (zh ? "产物不可用" : "Artifact unavailable")}</span>;
              return <ArtifactReferenceItem standalone={standalone} localWorkspace={projection.actor?.environment?.environment.kind === "local" && !projection.actor.parent_actor_id} key={projection.actorId + ":" + entryId} actorId={projection.actorId} entryId={entryId} path={path} label={label} inlineImage={inlineImage} zh={zh} read={reader} />;
            } : undefined,
            resolveFileLink(href) {
              const file = markdownWorkspaceFile(href, workspace ?? "");
              if (file === undefined) return undefined;
              if (!file || !workspace || !openFile) return null;
              return () => openFile(file.path, file.line);
            },
          }),
        },
        respondInteraction,
      }),
    [active, theme, rawMode, projection.protocol, projection.traits, respondInteraction, workspace, openFile, artifactEntries, reader, zh, projection.actorId, projection.actor],
  );

  const groupedCoding = !rawMode && projection.protocol === CODING_PROTOCOL_ID;
  const durable = useMemo(
    () => groupedCoding ? groupCodingTools(subagentTimelineEntries(projection.entries)) : null,
    [projection.entries, groupedCoding],
  );

  const missingMcpKey = useMemo(
    () => durable && readMcpCallTargets ? JSON.stringify(unresolvedMcpEffects(durable)) : "[]",
    [durable, readMcpCallTargets],
  );
  const [resolvedMcp, setResolvedMcp] = useState<{ actorId: string; targets: Readonly<Record<string, SessionMcpTarget>> }>();
  useEffect(() => {
    if (!readMcpCallTargets || missingMcpKey === "[]") return;
    let stale = false;
    void readMcpCallTargets(JSON.parse(missingMcpKey) as string[]).then(targets => {
      if (!stale) setResolvedMcp({ actorId: projection.actorId, targets });
    }).catch(() => { /* Legacy rows remain unnamed when their effect metadata is unavailable. */ });
    return () => { stale = true; };
  }, [projection.actorId, missingMcpKey, readMcpCallTargets]);
  const displayed = useMemo(
    () => durable && resolvedMcp?.actorId === projection.actorId
      ? applyMcpEffectTargets(durable, resolvedMcp.targets) : durable,
    [durable, resolvedMcp, projection.actorId],
  );
  const ephemeral = useMemo(
    () => Object.values(projection.ephemeralByCallId),
    [projection.ephemeralByCallId],
  );
  const segments = useMemo(() => {
    if (displayed) {
      const modelStreams = ephemeral.filter(call => call.kind === "model");
      return modelStreams.length ? appendStreamingTools(displayed, modelStreams) : displayed;
    }
    return projection.entries
      .filter(entry => !isCodingModelContextEntryKind(entry.kind))
      .map(entry => ({ kind: "entry" as const, entry, key: entry.entry_id }));
  }, [displayed, ephemeral, projection.entries]);

  // Place the current checklist before the operation group that produced it.
  // Old snapshots without a matching write retain their normal widget placement.
  const todoGroup = useMemo(() => {
    if (!groupedCoding) return undefined;
    let current: string | undefined;
    for (const segment of segments) {
      if (segment.kind === "entry" && segment.entry.kind === "conversation.user_msg") current = undefined;
      if (segment.kind === "tools" && segment.rows.some(row => row.name === "todo_write" && row.result?.ok)) {
        current = segment.key;
      }
    }
    return current;
  }, [groupedCoding, segments]);
  const { inlineTodo, aboveWidgets, belowWidgets } = useMemo(() => {
    let todo: ReactNode = null;
    const above: ReactNode[] = [];
    const below: ReactNode[] = [];
    for (const [key, payload] of Object.entries(projection.widgetsByKey ?? {})) {
      const node = active.registry.resolveWidgetNode(key, payload, renderCtx);
      if (node === null || node === undefined) continue;
      if (key === "todo" && todoGroup) todo = node;
      else if (payload.placement === "belowEditor") below.push(node);
      else above.push(node);
    }
    return { inlineTodo: todo, aboveWidgets: above, belowWidgets: below };
  }, [projection.widgetsByKey, active.registry, renderCtx, todoGroup]);

  const renderEntry = useCallback((entry: StateEntryRecord) => {
    if (groupedCoding && (entry.kind === "coding.subagent_report" || entry.kind === "coding.subagent_result")) {
      const task = readSubagentReportView(entry);
      if (task) return <SubagentTaskCard task={task} chinese={zh} inConversation
        incoming={entry.kind === "coding.subagent_report"}
        openSession={entry.kind === "coding.subagent_report" ? openSubagent : undefined} />;
    }
    return active.registry.resolveEntryNode(entry, renderCtx);
  }, [groupedCoding, zh, openSubagent, active.registry, renderCtx]);

  return (
    <MessageList data-duya-timeline={projection.actorId}>
      {segments.map(segment => segment.kind === "model"
        ? <Fragment key={segment.key}>{active.registry.resolveEphemeralNode(segment.stream, renderCtx)}</Fragment>
        : <MemoTimelineSegment
            key={segment.key}
            segment={segment}
            renderEntry={renderEntry}
            renderCtx={renderCtx}
            zh={zh}
            workspace={workspace}
            openFile={openFile}
            openSubagent={openSubagent}
            inlineTodo={segment.key === todoGroup ? inlineTodo : null}
          />)}
      {ephemeral.filter(eph => !groupedCoding || eph.kind !== "model").map((eph) =>
        active.registry.resolveEphemeralNode(eph, renderCtx),
      )}
      {aboveWidgets}
      {!interactionsInComposer && renderPendingInteraction(active, projection.pendingInteraction, renderCtx)}
      {!interactionsInComposer && projection.backgroundInteraction?.id !== projection.pendingInteraction?.id &&
        renderPendingInteraction(active, projection.backgroundInteraction, renderCtx)}
      {belowWidgets}
    </MessageList>
  );
}

export interface UiShellHostProps {
  readonly sidebarHost?: HostSidebar;
  readonly activated?: ActivatedUi;
  readonly hub?: SessionHubPort<SessionProjection>;
  readonly readSession?: ReadSession;
  readonly projection?: SessionProjection | null;
  readonly sessions?: ReadonlyArray<SessionSummary>;
  readonly theme?: UiThemeMode;
  readonly rawMode?: boolean;
  readonly defaultSessionInput?: CreateSessionInput;
  readonly newChat?: import("../../extensions/types").UiShellRenderProps["newChat"];
  readonly onSelectSession?: (actorId: string) => Promise<void>;
  readonly onCreateSession?: (prompt?: string) => Promise<void> | void;
  readonly onChooseWorkspace?: () => void;
  readonly hostActions?: ReadonlyArray<UiHostAction>;
  readonly onSend?: (text: string, attachments?: readonly CodingAttachmentDraft[], mentions?: readonly MentionBinding[]) => Promise<void> | void;
  readonly onSteer?: (text: string, attachments?: readonly CodingAttachmentDraft[], mentions?: readonly MentionBinding[]) => Promise<void> | void;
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
  sidebarHost,
  activated: propActivated,
  hub,
  readSession,
  projection: propProjection,
  sessions: propSessions,
  theme = "dark",
  rawMode: propRawMode,
  defaultSessionInput,
  newChat,
  onSelectSession,
  onCreateSession,
  onChooseWorkspace,
  hostActions,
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
  const localRawMode = useCodingRawConversation();
  const rawMode = propRawMode ?? localRawMode;

  const subscribe = useMemo(() => (notify: () => void) =>
    hub ? subscribeStreamFrames(hub, notify) : () => {}, [hub]);
  const hubSnapshot = useSyncExternalStore(
    subscribe,
    hub ? hub.getSnapshot : () => EMPTY_HUB_SNAPSHOT,
    () => EMPTY_HUB_SNAPSHOT,
  );

  const projection = propProjection !== undefined ? propProjection : hubSnapshot.activeProjection;
  const rawSessions = propSessions ?? hubSnapshot.summaries;
  const sessions = useMemo(() => rawSessions.map(row => {
    const observation = hub?.getHandle(row.actorId)?.store.getSnapshot();
    return observation ? { ...row, status: observation.status, activity: codingSessionActivity(observation) } : row;
  }), [rawSessions, hub, hubSnapshot]);
  const activeHandle = hub?.getActive() ?? null;
  const attachmentPort = useContext(CodingAttachments);
  const zh = useUiLocale().toLowerCase().startsWith("zh");

  const handleSend =
    onSend ??
    (activeHandle ? async (text: string, drafts: readonly CodingAttachmentDraft[] = [], mentions: readonly MentionBinding[] = []) => {
      const attachments = await uploadCodingAttachments(attachmentPort, activeHandle.actorId, drafts, undefined, zh);
      await activeHandle.send(encodeCodingInput(text, { attachments, mentions }));
    } : undefined);
  const handleSteer =
    onSteer ??
    (activeHandle ? async (text: string, drafts: readonly CodingAttachmentDraft[] = [], mentions: readonly MentionBinding[] = []) => {
      const state = activeHandle.store.getSnapshot() as SessionProjection & { turnId?: string | null };
      const expectedTurnId = state.turnId ?? undefined;
      const attachments = await uploadCodingAttachments(attachmentPort, activeHandle.actorId, drafts, undefined, zh);
      await activeHandle.steer(encodeCodingInput(text, { steer: true, expectedTurnId, attachments, mentions }));
    } : undefined);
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
    <SessionBranchProvider hub={hub} activeHandle={activeHandle} projection={projection} zh={zh} enabled={!newChat && !rawMode}>
      {active.shell.render({
        sidebarHost,
        projection,
        newChat,
        sessions,
        readSession,
        registry: active.registry,
        theme,
        rawMode,
        markdown: active.markdown,
        processJobSession: activeHandle?.actorId === projection?.actorId ? activeHandle ?? undefined : undefined,
        permissionSession: activeHandle?.actorId === projection?.actorId ? activeHandle ?? undefined : undefined,
        onLoadOlderEntries: activeHandle?.actorId === projection?.actorId ? activeHandle?.loadOlderEntries : undefined,
        onApprovePlan: activeHandle?.actorId === projection?.actorId && activeHandle
          ? async (revision) => {
              const prompt = zh ? "开始实施已批准的计划。" : "Implement the approved plan.";
              await activeHandle.send(encodeCodingInput(prompt, { plan: { action: "approve", revision } }),
                `coding-plan-approve:${revision}`);
            }
          : undefined,
        onSetModelProfile: activeHandle?.actorId === projection?.actorId && activeHandle
          ? profileId => selectSessionModelProfile(activeHandle, profileId) : undefined,
        onSetThinkingLevel: activeHandle?.actorId === projection?.actorId && activeHandle
          ? effort => setSessionReasoningEffort(activeHandle, effort) : undefined,
        onRunAgentCommand: activeHandle
          ? async (name, argument) => { await sendAgentCommand(activeHandle, name, argument); }
          : undefined,
        onSend: handleSend,
        onSteer: handleSteer,
        onCancel: handleCancel,
        onSelectSession: onSelectSession ?? (hub ? (actorId) => hub.openOrFocus(actorId).then(() => {}) : undefined),
        onCreateSession:
          onCreateSession ??
          (hub && defaultSessionInput
            ? () => hub.createAndFocus(defaultSessionInput).then(() => {})
            : undefined),
        onChooseWorkspace,
        hostActions,
        onToggleRawMode: propRawMode === undefined ? () => setCodingRawConversation(!rawMode) : undefined,
        onRespondInteraction: handleRespondInteraction,
      })}
    </SessionBranchProvider>
  );
}

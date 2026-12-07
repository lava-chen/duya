import type {
  ActorRecord,
  ActorStatus,
  ClientListActorEntriesReply,
  JournalEvent,
  JsonValue,
  TrapRecord,
  TrapStatus,
} from "@duya-ai/protocol";
import type { StyledLine, ThemeTokens } from "./style.js";
import type { AnsiPalette, ThemeName } from "./theme.js";
import type { LinkContext, MarkdownService, TerminalCapabilities } from "./types.js";

export interface TuiProtocolKeyEvent {
  readonly name?: string;
  readonly sequence: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
}

export interface TuiProtocolSlashCommand {
  readonly id: string;
  readonly description: string;
  readonly argument?: string;
  readonly aliases?: ReadonlyArray<string>;
}

export interface ChildPeekRequest {
  readonly actorId: string;
  readonly taskId?: string;
  readonly title?: string;
  readonly workerTemplate?: string;
}

export interface TuiProtocolJournalWatchArgs {
  readonly actor_id: string;
  readonly from_seq: number;
  readonly include_ephemeral?: boolean;
  readonly include_children?: boolean;
}

export interface TuiProtocolWatchHandle {
  unwatch(): Promise<void>;
}

export type TuiConnectionState = "connected" | "reconnecting" | "disconnected";

export interface TuiProtocolHostClient {
  getActor(actorId: string): Promise<{ actor: ActorRecord }>;
  getEntries(args: {
    actor_id: string;
    after_seq?: number | null;
    limit?: number | null;
  }): Promise<ClientListActorEntriesReply>;
  listActors(opts?: {
    status?: ActorStatus;
    parent_actor_id?: string;
    limit?: number;
  }): Promise<{ actors: ActorRecord[] }>;
  listTraps(actorId?: string | null, status?: TrapStatus | null): Promise<{ traps: TrapRecord[] }>;
  resolveTrap(req: {
    trap_id: string;
    decision: "approve" | "deny";
    payload?: JsonValue | null;
    idempotency_key: string;
  }): Promise<{ trap_status: TrapStatus }>;
  sendChannel(req: {
    actor_id: string;
    payload: JsonValue;
    priority?: "normal" | "steer";
    correlation_id?: string | null;
    idempotency_key: string;
  }): Promise<{ seq: number; actor_woken: boolean }>;
  signalActor(
    actorId: string,
    signal: "CANCEL" | "PAUSE" | "RESUME" | "KILL",
    reason?: string | null,
  ): Promise<{ status: ActorStatus; cancel_gen: number }>;
  watchJournal(
    args: TuiProtocolJournalWatchArgs,
    handlers: {
      onEvent?: (event: JournalEvent) => void;
      onDelta?: (delta: {
        actor_id: string;
        call_id: string;
        chunk_index: number;
        data: JsonValue;
      }) => void;
      onEphemeral?: (ephemeral: {
        actor_id: string;
        topic: string;
        correlation_id: string | null;
        coalesce?: boolean;
        payload: JsonValue;
      }) => void;
    },
  ): Promise<TuiProtocolWatchHandle>;
  readWorkspaceFile?(actorId: string, path: string): Promise<string>;
  listWorkspaceReview?(
    actorId: string,
    query?: { base?: string; ignoreWhitespace?: boolean },
  ): Promise<{
    isGitRepo: boolean;
    branch?: string | null;
    files: ReadonlyArray<{
      path: string;
      status: string;
      additions: number | null;
      removals: number | null;
    }>;
    truncated?: boolean;
  }>;
  readWorkspaceReview?(
    actorId: string,
    path: string,
    query?: { base?: string; ignoreWhitespace?: boolean },
  ): Promise<{
    patch: string;
    binary?: boolean;
    truncated?: boolean;
  }>;
  onConnectionStateChange?(listener: (state: TuiConnectionState) => void): () => void;
  reconnect?(): Promise<void>;
}

export interface TuiProtocolRenderLayout {
  readonly width: number;
  readonly height: number;
  readonly readonlyMode: boolean;
  readonly theme: ThemeName;
  readonly themeTokens: ThemeTokens;
  readonly palette: AnsiPalette;
  readonly markdown: MarkdownService;
  readonly linkContext: LinkContext;
  readonly rawMode: boolean;
  readonly mouse: boolean;
  readonly composerText: string;
  readonly composerCursor: number;
  readonly scrollOffset: number;
  readonly notice: string | null;
  readonly activeChildPeek: ChildPeekRequest | null;
  readonly connectionState: TuiConnectionState;
}

export interface TuiProtocolAttachContext<TState = unknown> {
  readonly actorId: string;
  readonly protocol: string | null;
  readonly traits: ReadonlyArray<string>;
  readonly readonlyMode: boolean;
  readonly host: TuiProtocolHostClient;
  readonly cwd: string;
  readonly home: string;
  readonly capabilities: TerminalCapabilities;
  openChildPeek(request: ChildPeekRequest): Promise<void> | void;
  closeChildPeek(): void;
  prefillComposer(text: string): void;
  invalidate(): void;
  showNotice(message: string): void;
  exit(): void;
}

export interface TuiProtocolCommandContext<TState = unknown> {
  readonly actorId: string;
  readonly readonlyMode: boolean;
  readonly composerEmpty: boolean;
  readonly width: number;
  readonly height: number;
  getState(): TState;
  setState(updater: TState | ((prev: TState) => TState)): void;
  openChildPeek(request: ChildPeekRequest): Promise<void> | void;
  closeChildPeek(): void;
  prefillComposer(text: string): void;
  showNotice(message: string): void;
  invalidate(): void;
  exit(): void;
}

export interface TuiProtocolSession<TState = unknown> {
  getState(): TState;
  setState?(updater: TState | ((prev: TState) => TState)): void;
  subscribe(listener: () => void): () => void;
  dispose(): Promise<void> | void;
  onResize?(width: number, height: number): void;
  onWheel?(direction: "up" | "down"): void;
  onReconnect?(): Promise<void> | void;
  handlesKey?(key: TuiProtocolKeyEvent): boolean;
}

/**
 * Protocol-agnostic TUI Client Shell extension contract.
 * Implementations bind to a protocol ID (e.g. `duya.coordinator/v1`,
 * `duya.conversation/v1`) and project Kernel actor/journal/trap state without
 * maintaining a local shadow database.
 */
export interface TuiProtocolExtension<TState = unknown> {
  readonly protocol: string;
  readonly traits?: ReadonlyArray<string>;
  readonly id?: string;
  readonly order?: number;
  readonly slashCommands?: ReadonlyArray<TuiProtocolSlashCommand>;
  attach(
    ctx: TuiProtocolAttachContext<TState>,
  ): TuiProtocolSession<TState> | Promise<TuiProtocolSession<TState>>;
  renderHeader(state: TState, layout: TuiProtocolRenderLayout): StyledLine[];
  renderMain(state: TState, layout: TuiProtocolRenderLayout): StyledLine[];
  renderSidePanel?(state: TState, layout: TuiProtocolRenderLayout): StyledLine[];
  renderActionPill?(state: TState, layout: TuiProtocolRenderLayout): StyledLine[];
  handleInput?(
    state: TState,
    text: string,
    ctx: TuiProtocolCommandContext<TState>,
  ): Promise<boolean | void> | boolean | void;
  handleKey?(
    state: TState,
    key: TuiProtocolKeyEvent,
    ctx: TuiProtocolCommandContext<TState>,
  ): Promise<boolean | void> | boolean | void;
}

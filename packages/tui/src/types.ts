import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import type { StyledLine, ThemeTokens } from "./style.js";
import type { AnsiPalette, ThemeName } from "./theme.js";

export type RendererTier = "user" | "protocol" | "trait" | "raw";

export interface TerminalCapabilities {
  hyperlinks: boolean;
  images: "kitty" | "iterm2" | null;
}

export type LinkTarget =
  | { kind: "web"; href: string }
  | { kind: "file"; href: string; path: string; line?: number; column?: number };

export interface LinkContext {
  cwd?: string;
  home?: string;
  hyperlinks?: boolean;
}

export interface DocumentBlock {
  id: string;
  key: string;
  render(width: number): readonly StyledLine[];
}

export interface EphemeralToolCallState {
  id: string;
  name: string;
  argsText: string;
}

export interface EphemeralCallState {
  callId: string;
  actorId: string;
  kind: "model" | "process" | "raw";
  text: string;
  thinking: string;
  toolCalls: Record<string, EphemeralToolCallState>;
  stdout: string;
  stderr: string;
  rawChunks: unknown[];
  lastChunkIndex: number;
}

export interface MarkdownRenderOptions extends LinkContext {
  width: number;
  themeId?: string;
  streaming?: boolean;
  incremental?: boolean;
  blockId?: string;
  now?: number;
  renderCodeFence?: (lang: string, code: string, width: number) => StyledLine[] | null;
}

export interface MarkdownService {
  readonly id?: string;
  blocks(source: string, options: MarkdownRenderOptions): DocumentBlock[];
  render(source: string, options: MarkdownRenderOptions): StyledLine[];
  retainStreams?(ids: ReadonlySet<string>): void;
  clearStreams?(): void;
  releaseStream?(id: string): void;
  themeTokens?(light: boolean): ThemeTokens;
  dispose?(): void;
}

export interface MarkdownRendererRegistration {
  readonly id: string;
  readonly priority?: number;
  create?(onInvalidate: () => void): MarkdownService;
  blocks?(source: string, options: MarkdownRenderOptions): DocumentBlock[];
  render?(source: string, options: MarkdownRenderOptions): StyledLine[];
  themeTokens?(light: boolean): ThemeTokens;
}

export interface CodeFenceRendererRegistration {
  readonly id: string;
  readonly languages?: ReadonlyArray<string>;
  readonly priority?: number;
  render(lang: string, code: string, width: number): StyledLine[] | null;
}

export interface ImageOverlayFrame {
  readonly frame: {
    readonly width: number;
    readonly height: number;
    readonly lines: readonly StyledLine[];
    readonly theme: ThemeTokens;
    readonly hyperlinks?: boolean;
    readonly color?: boolean;
  };
  readonly before?: string;
  readonly graphics?: string;
  readonly redraw?: boolean;
}

export interface ImageOverlayInstance {
  readonly target: LinkTarget;
  render(width: number, height: number, theme: ThemeTokens, color: boolean): ImageOverlayFrame;
  close(): string;
}

export interface ImageRendererRegistration {
  readonly id: string;
  readonly priority?: number;
  isSupported(caps: TerminalCapabilities): boolean;
  createOverlay(
    target: LinkTarget,
    caps: TerminalCapabilities,
    onUpdate: () => void,
  ): ImageOverlayInstance;
  dispose?(): void;
}

export interface LinkHandlerContext {
  readonly id: string;
  readonly capabilities: TerminalCapabilities;
  showImageOverlay(target: LinkTarget): boolean;
}

export interface LinkHandlerRegistration {
  readonly id: string;
  readonly priority?: number;
  match(target: LinkTarget, linkId: string): boolean;
  handle(target: LinkTarget, ctx: LinkHandlerContext): Promise<boolean> | boolean;
}

export interface ToolResultPresentation {
  kind: string;
  toolCallId: string;
  toolName: string;
  ok: boolean;
  output: unknown;
  sourceCallId?: string;
  error?: string;
  offloadedPath?: string;
}

export interface InteractionPresentation {
  id: string;
  uiKind: string;
  assistantEntryId: string;
  toolCallId: string;
  toolName: string;
  payload: JsonValue;
}

/** One background job as a host needs to see it. */
export interface TuiSessionJob {
  readonly jobId: string;
  readonly status: string;
  readonly detached: boolean | undefined;
}

export interface TuiSessionCapabilityRegistration {
  readonly protocol: string;
  readonly id: string;
  /** Reads a display value from the session projection. */
  read?(projection: unknown): string | undefined;
  /** Reads the session's background jobs, newest first. */
  jobs?(projection: unknown, actorId: string): readonly TuiSessionJob[];
  /** Performs the capability against a live session. */
  run?(session: TuiSessionCapabilityTarget, argument: string): Promise<void>;
  /** Slash command this capability contributes to the host menu. */
  command?: { readonly id: string; readonly description: string; readonly argument?: string };
}

/** The live-session surface a session capability may use. */
export interface TuiSessionCapabilityTarget {
  readonly actorId: string;
  readonly protocol: string | null;
  readonly store: {
    getSnapshot(): unknown;
    subscribe(listener: () => void): () => void;
  };
  send(payload: JsonValue, idempotencyKey?: string): Promise<unknown>;
}

export interface TuiInteractionHandlerRegistration {
  readonly uiKind: string;
  handle(
    session: TuiSessionCapabilityTarget,
    pending: InteractionPresentation,
    userInput: string,
  ): Promise<{ value: JsonValue; cancelled?: boolean; notice: string } | undefined>;
}

/**
 * A host-side effect an agent may request but never perform.
 *
 * The host keeps an allowlist of these identifiers and runs the effect itself,
 * so declaring one never grants an agent the ability to run it.
 */
export type TuiHostEffect = "user-mcp-install";

export interface TuiHostAuthorizedInteractionRegistration {
  readonly protocol: string;
  readonly uiKind: string;
  readonly toolName: string;
  /** The host-side effect this interaction requests. The host runs it, not the agent. */
  readonly effect: TuiHostEffect;
  /** Words the user must type. Defaults to `INSTALL` / `SKIP`. */
  readonly approveWord?: string;
  readonly declineWord?: string;
  /** Parses an untrusted payload, or returns undefined when it is invalid. */
  parse(payload: JsonValue): { id: string; transport: unknown } | undefined;
  /** Renders the proposal for the user's review. */
  describe(payload: JsonValue): string;
}

export interface WidgetPresentation {
  key: string;
  placement?: "aboveEditor" | "belowEditor";
  content: JsonValue;
}

export interface TuiRenderContext {
  readonly cols: number;
  readonly theme: ThemeName;
  readonly palette: AnsiPalette;
  readonly rawMode: boolean;
  readonly markdown: MarkdownService;
  readonly linkContext: LinkContext;
  readonly protocol: string | null;
  readonly traits: ReadonlyArray<string>;
  renderToolCall(name: string, input: Record<string, unknown>): DocumentBlock[];
  renderToolResult(entry: ToolResultPresentation): DocumentBlock[];
}

export interface RendererRegistration {
  readonly id: string;
  readonly tier?: RendererTier;
  readonly protocol?: string;
  readonly trait?: string;
  readonly entryKind?: string;
  readonly toolName?: string;
  readonly uiKind?: string;
  readonly widgetKey?: string;
  readonly priority?: number;
  renderEntry?(entry: StateEntryRecord, ctx: TuiRenderContext): DocumentBlock[] | null;
  renderToolCall?(
    name: string,
    input: Record<string, unknown>,
    ctx: TuiRenderContext,
  ): DocumentBlock[] | null;
  renderToolResult?(
    entry: ToolResultPresentation,
    ctx: TuiRenderContext,
  ): DocumentBlock[] | null;
  renderEphemeral?(eph: EphemeralCallState, ctx: TuiRenderContext): DocumentBlock[] | null;
  renderWidget?(
    key: string,
    payload: WidgetPresentation,
    ctx: TuiRenderContext,
  ): DocumentBlock[] | null;
  renderInteraction?(
    req: InteractionPresentation,
    cols: number,
    palette: AnsiPalette,
  ): StyledLine[] | null;
  formatInteractionResponse?(
    req: InteractionPresentation,
    rawInput: string,
  ): JsonValue | undefined;
}

export interface TuiExtensionCommand {
  readonly id: string;
  readonly description: string;
  readonly argument?: string;
  /** Client commands are selected by ID, never routed as chat text. */
  run?(context:{actorId:string;protocol:string|null;argument:string;showNotice(text:string):void}): Promise<void> | void;
}

export interface TuiKeybindingRegistration {
  readonly id: string;
  readonly chord: string;
  readonly description: string;
}

export interface TuiExtensionApi {
  registerRenderer(reg: RendererRegistration): void;
  registerTheme(override: Partial<AnsiPalette>): void;
  registerProtocolTraits?(protocol: string, traits: ReadonlyArray<string>): void;
  registerProtocolExtension?<TState = unknown>(ext: import("./protocol-extension.js").TuiProtocolExtension<TState>): void;
  registerCommand?(cmd: TuiExtensionCommand): void;
  registerComposerInput?(contribution: import("@duya/plugin/session").ComposerInputContribution): void;
  registerKeybinding?(kb: TuiKeybindingRegistration): void;
  registerMarkdownRenderer?(reg: MarkdownRendererRegistration): void;
  registerCodeFenceRenderer?(reg: CodeFenceRendererRegistration): void;
  registerImageRenderer?(reg: ImageRendererRegistration): void;
  registerLinkHandler?(reg: LinkHandlerRegistration): void;
  /**
   * Contributes a session-scoped capability for one protocol.
   *
   * Lets a host drive agent-specific session state (model profile, reasoning
   * effort, background jobs) through declared capabilities instead of importing
   * the agent. This is a general gap: every harness that owns session state
   * needs it, not just one agent.
   */
  registerSessionCapability?(reg: TuiSessionCapabilityRegistration): void;
  /**
   * Contributes a handler for one interaction `uiKind`.
   *
   * The host resolves it by `uiKind`, so it never needs to know an agent's
   * interaction kinds or their payload shapes.
   */
  registerInteractionHandler?(reg: TuiInteractionHandlerRegistration): void;
  /**
   * Declares an interaction whose approval the host must perform.
   *
   * The agent supplies the proposal shape and its parser; the host keeps the
   * authorization decision and performs the effect. Declaring this therefore
   * never lets an agent perform the effect itself.
   */
  registerHostAuthorizedInteraction?(reg: TuiHostAuthorizedInteractionRegistration): void;
}

export interface TuiExtension {
  readonly name: string;
  readonly order?: number;
  readonly theme?: Partial<AnsiPalette>;
  register(api: TuiExtensionApi): void;
}

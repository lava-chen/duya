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
}

export interface TuiExtension {
  readonly name: string;
  readonly order?: number;
  readonly theme?: Partial<AnsiPalette>;
  register(api: TuiExtensionApi): void;
}

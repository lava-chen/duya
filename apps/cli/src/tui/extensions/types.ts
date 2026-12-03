import type { EphemeralCallState } from "@duya/client";
import type { LocalHostHandle } from "@duya/client/host";
import type {
  ConversationToolResultEntry,
  PendingInteraction,
  UiWidgetPayload,
} from "@duya/harness/protocol";
import type { StateEntryRecord } from "@duya/protocol";
import type {
  Hit,
  KeyEvent,
  StyledLine,
  SurfaceFrame,
  ThemeTokens,
} from "../engine/index.js";
import type { TerminalCapabilities } from "../engine/terminal/capabilities.js";
import type { LinkContext, LinkTarget } from "../links/target.js";
import type { DocumentBlock } from "../rendering/document.js";
import type { TuiExtensionRegistry } from "../runtime/registry.js";
import type { AnsiPalette, ThemeName } from "../theme.js";

export type RendererTier = "user" | "protocol" | "trait" | "raw";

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
  readonly frame: SurfaceFrame;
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

export interface TuiShellContext {
  readonly host: LocalHostHandle;
  readonly cwd: string;
  readonly home: string;
  readonly capabilities: TerminalCapabilities;
  readonly autoApproveProcess?: boolean;
  readonly theme?: ThemeName;
  readonly registry: TuiExtensionRegistry;
  readonly markdownBinding?: string;
  readonly onInvalidate: () => void;
  readonly onExit: () => void;
}

export interface TuiShellInstance {
  readonly theme: ThemeTokens;
  init(actorId?: string | null): Promise<void>;
  subscribe(listener: () => void): () => void;
  getView(): string;
  isOverlayView(): boolean;
  renderSession(
    width: number,
    height: number,
    mouse: boolean,
    fullscreen: boolean,
  ): { lines: StyledLine[]; history: StyledLine[] };
  renderOverlay(width: number, height: number): StyledLine[];
  handleKey(event: KeyEvent): Promise<void> | void;
  insertText(text: string): Promise<void> | void;
  handleWheel(direction: "up" | "down", hit?: Hit): Promise<void> | void;
  handleClick(hit: Hit, helpers: { toggleMouse: () => void }): Promise<void> | void;
  showNotice(message: string): void;
  dispose(): Promise<void> | void;
}

export interface TuiShellRegistration {
  readonly id: string;
  readonly name: string;
  readonly priority?: number;
  create(ctx: TuiShellContext): TuiShellInstance;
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
  renderToolResult(entry: ConversationToolResultEntry): DocumentBlock[];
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
    entry: ConversationToolResultEntry,
    ctx: TuiRenderContext,
  ): DocumentBlock[] | null;
  renderEphemeral?(eph: EphemeralCallState, ctx: TuiRenderContext): DocumentBlock[] | null;
  renderWidget?(
    key: string,
    payload: UiWidgetPayload,
    ctx: TuiRenderContext,
  ): DocumentBlock[] | null;
  renderInteraction?(
    req: PendingInteraction,
    cols: number,
    palette: AnsiPalette,
  ): StyledLine[] | null;
}

export interface TuiExtensionCommand {
  readonly id: string;
  readonly description: string;
  readonly argument?: string;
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
  registerCommand?(cmd: TuiExtensionCommand): void;
  registerKeybinding?(kb: TuiKeybindingRegistration): void;
  registerMarkdownRenderer?(reg: MarkdownRendererRegistration): void;
  registerCodeFenceRenderer?(reg: CodeFenceRendererRegistration): void;
  registerImageRenderer?(reg: ImageRendererRegistration): void;
  registerLinkHandler?(reg: LinkHandlerRegistration): void;
  registerShell?(reg: TuiShellRegistration): void;
}

export interface TuiExtension {
  readonly name: string;
  readonly order?: number;
  readonly theme?: Partial<AnsiPalette>;
  register(api: TuiExtensionApi): void;
}

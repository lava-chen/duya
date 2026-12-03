import type { LocalHostHandle } from "@duya/client/host";
import type {
  TuiExtension as SdkTuiExtension,
  TuiExtensionApi as SdkTuiExtensionApi,
  TuiRenderContext,
} from "@duya/tui-sdk";
import type {
  Hit,
  KeyEvent,
  StyledLine,
  ThemeTokens,
} from "../engine/index.js";
import type { TerminalCapabilities } from "../engine/terminal/capabilities.js";
import type { TuiExtensionRegistry } from "../runtime/registry.js";
import type { ThemeName } from "../theme.js";

export type {
  CodeFenceRendererRegistration,
  ImageOverlayFrame,
  ImageOverlayInstance,
  ImageRendererRegistration,
  LinkHandlerContext,
  LinkHandlerRegistration,
  MarkdownRendererRegistration,
  MarkdownRenderOptions,
  MarkdownService,
  RendererRegistration,
  RendererTier,
  TuiExtensionCommand,
  TuiKeybindingRegistration,
  TuiRenderContext,
} from "@duya/tui-sdk";

export interface TuiShellContext {
  readonly host: LocalHostHandle;
  readonly cwd: string;
  readonly home: string;
  readonly capabilities: TerminalCapabilities;
  readonly autoApproveProcess?: boolean;
  readonly defaultHarnessName?: string | null;
  readonly defaultProtocol?: string | null;
  readonly defaultTraits?: ReadonlyArray<string>;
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

export type TuiExtensionApi = SdkTuiExtensionApi<TuiShellRegistration>;
export type TuiExtension = SdkTuiExtension<TuiShellRegistration>;
export type { TuiRenderContext as TuiSdkRenderContext };

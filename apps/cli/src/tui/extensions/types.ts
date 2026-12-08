import type { MarketplacePort } from "@duya/plugin";
import type { TuiAutoReview } from "../auto-review.js";
import type { TuiAutoWorkspace } from "../session-profile.js";
import type { EnvironmentBinding } from "@duya-ai/protocol";
import type { PresentedHost } from "../../agent-session.js";
import type { HostModelRegistryService, formatModelProfileLabel } from "@duya/client/host";
import type { OpenSessionHandle } from "../../agent-session.js";
import type { AgentCommandDescriptor, PendingInteraction } from "@duya/agent-coding/presentation";
import type { GrantSpec, JsonValue } from "@duya-ai/protocol";
import type {
  TuiConnectionState,
  TuiExtension as SdkTuiExtension,
  TuiExtensionApi as SdkTuiExtensionApi,
  TuiProtocolHostClient,
  TuiRenderContext,
} from "@duya/tui";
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
  ChildPeekRequest,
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
  TuiConnectionState,
  TuiExtensionCommand,
  TuiKeybindingRegistration,
  TuiProtocolAttachContext,
  TuiProtocolCommandContext,
  TuiProtocolExtension,
  TuiProtocolHostClient,
  TuiProtocolKeyEvent,
  TuiProtocolRenderLayout,
  TuiProtocolSession,
  TuiProtocolSlashCommand,
  TuiRenderContext,
} from "@duya/tui";

export type TuiAgentClientAction = (action: string, session: OpenSessionHandle, argument: string) => Promise<string>;

export type TuiHostInteraction = (
  session: OpenSessionHandle, pending: PendingInteraction, userInput: string,
) => Promise<{ value: JsonValue; cancelled?: boolean; notice: string } | undefined>;

export interface TuiHarnessChoice {
  readonly name: string;
  readonly protocol: string;
  readonly traits: readonly string[];
  readonly grants: GrantSpec[];
}

export interface TuiShellContext {
  readonly sessions: PresentedHost["sessions"];
  readonly listComposerResources?: (prefix:string) => Promise<readonly {resource:string}[]>;
  readonly protocolHost?: TuiProtocolHostClient;
  readonly reconnectProtocolHost?: () => Promise<TuiProtocolHostClient>;
  readonly modelProfiles: ReadonlyArray<{ id: string } & ReturnType<typeof formatModelProfileLabel>>;
  readonly modelRegistry: HostModelRegistryService;
  readonly mountModelProfile?: (id: string) => Promise<void>;
  readonly readModelServiceStatus?: () => Promise<unknown>;
  readonly cwd: string;
  environment?: EnvironmentBinding;
  startNewSession?: boolean;
  readonly home: string;
  readonly capabilities: TerminalCapabilities;
  readonly grants: GrantSpec[];
  readonly harnessChoices?: ReadonlyArray<TuiHarnessChoice>;
  readonly agentClientCommandProtocol?: string;
  readonly agentClientCommands?: ReadonlyArray<AgentCommandDescriptor>;
  readonly runAgentClientAction?: TuiAgentClientAction;
  readonly runHostInteraction?: TuiHostInteraction;
  readonly provisionAutoWorkspace?: TuiAutoWorkspace;
  readonly autoReview?: TuiAutoReview;
  readonly marketplace?: MarketplacePort;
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
  renderOverlay(width: number, height: number, mouse: boolean): StyledLine[];
  handlesKey?(event: KeyEvent): boolean;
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

/** CLI-internal extension API adding host shell registration on top of `@duya/tui`. */
export interface TuiExtensionApi extends SdkTuiExtensionApi {
  registerShell?(reg: TuiShellRegistration): void;
}

export interface TuiExtension extends Omit<SdkTuiExtension, "register"> {
  register(api: TuiExtensionApi): void;
}
export type { TuiRenderContext as TuiSdkRenderContext };

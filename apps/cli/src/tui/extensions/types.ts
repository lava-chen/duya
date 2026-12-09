import type { AgentCommandDescriptor, MarketplacePort } from "@duya/plugin";
import type { TuiAutoReview } from "../auto-review.js";
import type { TuiAutoWorkspace } from "../session-profile.js";
import type { EnvironmentBinding } from "@duya-ai/protocol";
import type { PresentedHost } from "../../agent-session.js";
import type { HostModelRegistryService, formatModelProfileLabel } from "@duya/client/host";
import type { OpenSessionHandle } from "../../agent-session.js";
import type { GrantSpec, JsonValue } from "@duya-ai/protocol";
import type {
  InteractionPresentation,
  TuiConnectionState,
  TuiExtension as SdkTuiExtension,
  TuiExtensionApi as SdkTuiExtensionApi,
  TuiHostAuthorizedInteractionRegistration as SdkHostAuthorizedInteraction,
  TuiInteractionHandlerRegistration as SdkInteractionHandler,
  TuiProtocolHostClient,
  TuiRenderContext,
  TuiSessionCapabilityRegistration as SdkSessionCapability,
  TuiSessionJob as SdkSessionJob,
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
  TuiSessionCapabilityTarget,
} from "@duya/tui";

export type TuiAgentClientAction = (action: string, session: OpenSessionHandle, argument: string) => Promise<string>;

export type TuiHostInteraction = (
  session: OpenSessionHandle, pending: InteractionPresentation, userInput: string,
) => Promise<{ value: JsonValue; cancelled?: boolean; notice: string } | undefined>;

/** One background job as the host needs to see it. */
export type TuiSessionJob = SdkSessionJob;

/**
 * Host-side handler for one interaction `uiKind`.
 *
 * Registered by an extension so the host never needs to know an agent's
 * interaction kinds or their payloads. The live session is the host's own
 * handle, which is structurally compatible with the SDK's narrower target.
 */
export interface TuiInteractionHandlerRegistration extends SdkInteractionHandler {
  handle(
    session: OpenSessionHandle,
    pending: InteractionPresentation,
    userInput: string,
  ): Promise<{ value: JsonValue; cancelled?: boolean; notice: string } | undefined>;
}

/**
 * An interaction whose approval the host must perform, not the agent.
 *
 * The agent declares which `uiKind`/`toolName` carries a proposal and how to
 * parse it; the host still owns the authorization decision and the effect, so
 * an agent can never install anything by declaring this capability.
 */
export interface TuiHostAuthorizedInteractionRegistration extends SdkHostAuthorizedInteraction {}

/**
 * Session-scoped capability contributed by an extension for one protocol.
 *
 * Lets the host drive agent-specific session state (model profile, effort,
 * background jobs) through declared capabilities instead of importing the agent.
 */
export interface TuiSessionCapabilityRegistration extends SdkSessionCapability {
  run?(session: OpenSessionHandle, argument: string): Promise<void>;
}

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
  readonly agentClientCommands?: ReadonlyMap<string, readonly AgentCommandDescriptor[]>;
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
  registerInteractionHandler?(reg: TuiInteractionHandlerRegistration): void;
  registerHostAuthorizedInteraction?(reg: TuiHostAuthorizedInteractionRegistration): void;
  registerSessionCapability?(reg: TuiSessionCapabilityRegistration): void;
}

export interface TuiExtension extends Omit<SdkTuiExtension, "register"> {
  register(api: TuiExtensionApi): void;
}
export type { TuiRenderContext as TuiSdkRenderContext };

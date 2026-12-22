import type { CodingPlanInput } from "../../presentation/index.js";
import type { MentionBinding, MentionSource } from "@duya/plugin/session";
import type { CodingAttachmentDraft } from "../coding-attachments";
import type { OpenSessionHandle } from "@duya/plugin/session";
import type { HostSidebar } from "@duya/ui";
import type { WorkbenchRailContribution, WorkbenchViewContribution, WorkbenchViewTab } from "@duya/ui/workspace";
import type { ReactNode } from "react";
import type { SessionSummary } from "@duya/plugin/session";
import type { IconName } from "@duya/ui/primitives";
import type { SessionProjection } from "../../presentation/projection";
import type { JsonValue } from "@duya-ai/protocol";
import type {
  EphemeralCallState,
  RendererTier,
  UiCodeFenceRendererRegistration,
  UiExtension as SdkUiExtension,
  UiExtensionApi as SdkUiExtensionApi,
  UiExtensionCommand as SdkUiExtensionCommand,
  UiMarkdownRendererRegistration,
  UiMarkdownRenderProps,
  UiMarkdownService,
  UiRenderContext,
  UiRendererRegistration,
  UiThemeMode,
} from "./rendering";
import type { UiExtensionRegistry } from "../workbench/runtime/registry";

export type {
  EphemeralCallState,
  RendererTier,
  UiCodeFenceRendererRegistration,
  UiMarkdownRendererRegistration,
  UiMarkdownRenderProps,
  UiMarkdownService,
  UiRenderContext,
  UiRendererRegistration,
  UiThemeMode,
};

export interface UiExtensionCommand extends SdkUiExtensionCommand {
  run?(ctx: UiWorkbenchContext, argument?: string): Promise<void> | void;
}

export type UiPanelPageTab = WorkbenchViewTab;

/** Host-level action surfaced in the workbench chrome instead of the permanent toolbar. */
export interface UiHostAction {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
  readonly disabled?: boolean;
  onSelect(): void;
}

export type CodingSessionSummary = SessionSummary & { activity?: "running" | "waiting" | "idle" };
export type ReadSession = (actorId: string) => Promise<Pick<OpenSessionHandle<SessionProjection>, "store" | "close">>;

export type ProcessJobSession = Pick<OpenSessionHandle<SessionProjection>, "actorId" | "processJobs">;

export interface UiWorkbenchContext {
  readonly theme: UiThemeMode;
  readonly rawMode: boolean;
  readonly activeActorId: string | null;
  readonly activeProjection: SessionProjection | null;
  readonly processJobSession?: ProcessJobSession;
  readonly sessions: ReadonlyArray<CodingSessionSummary>;
  readonly readSession?: ReadSession;
  readonly markdown: UiMarkdownService;
  openPanel(
    pageId: string,
    title?: string,
    params?: Readonly<Record<string, unknown>>,
  ): string;
  closePanel(tabId: string): void;
  selectSession?(actorId: string): Promise<void> | void;
  createSession?(prompt?: string, workspace?: string): Promise<void> | void;
  readonly sendMessage?: (text: string) => Promise<void> | void;
  toggleRawMode?(): void;
  /** Opens the host workspace picker; absent when the host owns workspace selection. */
  chooseWorkspace?(): void;
}

export type UiPanelPageRegistration = WorkbenchViewContribution<UiWorkbenchContext>;

/** Workspace-scoped metadata contributed by extensions, e.g. the current git branch. */
export interface UiWorkspaceInfoRegistration {
  readonly id: string;
  readonly priority?: number;
  info(
    ctx: UiWorkbenchContext,
  ): Promise<{ readonly branch?: string | null } | null> | { readonly branch?: string | null } | null;
}

export interface UiSidebarSectionRegistration {
  readonly id: string;
  readonly order?: number;
  readonly priority?: number;
  render(ctx: UiWorkbenchContext): ReactNode;
}

export type UiRailActionRegistration = WorkbenchRailContribution<UiWorkbenchContext>;

export interface UiShellRenderProps {
  readonly sidebarHost?: HostSidebar;
  readonly projection: SessionProjection | null;
  readonly sessions?: ReadonlyArray<CodingSessionSummary>;
  readonly readSession?: ReadSession;
  readonly registry: UiExtensionRegistry;
  readonly theme: UiThemeMode;
  readonly rawMode: boolean;
  readonly markdown: UiMarkdownService;
  readonly newChat?: { readonly selectors: ReactNode; readonly pending: boolean; readonly blocked?: boolean; readonly notice?: ReactNode; readonly mentionScope?: string; readonly initialDraft?: { id: string; text: string }; submit(text: string, attachments?: readonly CodingAttachmentDraft[], mentions?: readonly MentionBinding[], model?: import("../workbench/runtime/models").NewSessionModel, plan?: CodingPlanInput): Promise<boolean> };
  readonly processJobSession?: ProcessJobSession;
  readonly permissionSession?: Pick<OpenSessionHandle<SessionProjection>, "actorId" | "send" | "approveTrap" | "denyTrap" | "readGrantPolicies" | "setGrantPolicies" | "readMcpCallTargets">;
  readonly composerCommands?: readonly {name:string; description:string; source?:string; argument?:string; run(argument:string):Promise<void>}[];
  readonly onSetModelProfile?: (profileId: string) => Promise<void>;
  readonly onSetThinkingLevel?: (effort: import("../workbench/runtime/models").ThinkingLevel) => Promise<void>;
  readonly onLoadOlderEntries?: () => Promise<void>;
  readonly onApprovePlan?: (revision: string) => Promise<void>;
  readonly onRunAgentCommand?: (name: string, argument: string) => Promise<void>;
  readonly onSend?: (text: string, attachments?: readonly CodingAttachmentDraft[], mentions?: readonly MentionBinding[]) => Promise<void> | void;
  readonly onSteer?: (text: string, attachments?: readonly CodingAttachmentDraft[], mentions?: readonly MentionBinding[]) => Promise<void> | void;
  readonly onCancel?: () => Promise<void> | void;
  readonly onSelectSession?: (actorId: string) => Promise<void> | void;
  readonly onCreateSession?: (prompt?: string, workspace?: string) => Promise<void> | void;
  readonly onToggleRawMode?: () => void;
  readonly onChooseWorkspace?: () => void;
  /** Opens a workspace panel from inside the stage, e.g. the composer's context menu. */
  readonly openPanel?: (pageId: string, params?: Readonly<Record<string, unknown>>) => void;
  /** Host actions rendered inside the header overflow menu. */
  readonly hostActions?: ReadonlyArray<UiHostAction>;
  /** Workspace context for the composer meta row and the drawer header. */
  readonly workspaceMeta?: {
    readonly name?: string | null;
    readonly branch?: string | null;
    readonly environment?: string;
  };
  readonly onRespondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => Promise<void> | void;
}

export interface UiWorkbenchStageRegistration {
  readonly id: string;
  readonly priority?: number;
  render(props: UiShellRenderProps): ReactNode;
}

export interface UiShellRegistration {
  readonly id: string;
  readonly name: string;
  readonly priority?: number;
  render(props: UiShellRenderProps): ReactNode;
}

/** Coding-internal workbench extension API extending `@duya/ui`'s public extension API. */
export interface UiExtensionApi extends SdkUiExtensionApi {
  registerCommand?(cmd: UiExtensionCommand): void;
  registerMentionSource?(source: (actorId:string|null)=>MentionSource | undefined): void;
  registerPanelPage?(reg: UiPanelPageRegistration): void;
  registerSidebarSection?(reg: UiSidebarSectionRegistration): void;
  registerRailAction?(reg: UiRailActionRegistration): void;
  registerShell?(reg: UiShellRegistration): void;
  registerWorkbenchStage?(reg: UiWorkbenchStageRegistration): void;
  registerWorkspaceInfo?(reg: UiWorkspaceInfoRegistration): void;
}

export interface UiExtension extends Omit<SdkUiExtension, "register"> {
  register(api: UiExtensionApi): void;
}

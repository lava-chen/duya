import type { ReactNode } from "react";
import type { EphemeralCallState, SessionProjection, SessionSummary } from "../../core/index.js";
import type {
  ConversationToolResultEntry,
  PendingInteraction,
  UiWidgetPayload,
} from "@duya/harness/protocol";
import type { JsonValue, StateEntryRecord } from "@duya/protocol";
import type { UiExtensionRegistry } from "../runtime/registry";

export type RendererTier = "user" | "protocol" | "trait" | "raw";
export type UiThemeMode = "light" | "dark";

export type UiThemeVariables = Readonly<Record<string, string>>;

export interface UiThemeOverride {
  readonly common?: UiThemeVariables;
  readonly light?: UiThemeVariables;
  readonly dark?: UiThemeVariables;
}

export interface UiMarkdownRenderProps {
  readonly source: string;
  readonly streaming?: boolean;
  readonly baseDirectory?: string | null;
  readonly renderCodeFence?: (lang: string, code: string) => ReactNode | null;
}

export interface UiMarkdownService {
  readonly id: string;
  render(props: UiMarkdownRenderProps): ReactNode;
}

export interface UiMarkdownRendererRegistration {
  readonly id: string;
  readonly priority?: number;
  render(props: UiMarkdownRenderProps): ReactNode;
}

export interface UiCodeFenceRendererRegistration {
  readonly id: string;
  readonly languages?: ReadonlyArray<string>;
  readonly priority?: number;
  render(lang: string, code: string): ReactNode | null;
}

export interface UiRenderContext {
  readonly theme: UiThemeMode;
  readonly rawMode: boolean;
  readonly protocol: string | null;
  readonly traits: ReadonlyArray<string>;
  readonly markdown: UiMarkdownService;
  readonly respondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => Promise<void> | void;
  renderToolCall(
    name: string,
    input: Record<string, unknown>,
    toolCallId?: string,
  ): ReactNode;
  renderToolResult(entry: ConversationToolResultEntry): ReactNode;
}

export interface UiRendererRegistration {
  readonly id: string;
  readonly tier?: RendererTier;
  readonly protocol?: string;
  readonly trait?: string;
  readonly entryKind?: string;
  readonly toolName?: string;
  readonly uiKind?: string;
  readonly widgetKey?: string;
  readonly priority?: number;
  renderEntry?(entry: StateEntryRecord, ctx: UiRenderContext): ReactNode | null;
  renderToolCall?(
    name: string,
    input: Record<string, unknown>,
    ctx: UiRenderContext,
    toolCallId?: string,
  ): ReactNode | null;
  renderToolResult?(
    entry: ConversationToolResultEntry,
    ctx: UiRenderContext,
  ): ReactNode | null;
  renderEphemeral?(eph: EphemeralCallState, ctx: UiRenderContext): ReactNode | null;
  renderWidget?(
    key: string,
    payload: UiWidgetPayload,
    ctx: UiRenderContext,
  ): ReactNode | null;
  renderInteraction?(
    req: PendingInteraction,
    ctx: UiRenderContext,
  ): ReactNode | null;
}

export interface UiExtensionCommand {
  readonly id: string;
  readonly description: string;
  readonly localizeDescription?: (locale: string) => string;
  readonly argument?: string;
  run?(ctx: UiWorkbenchContext): Promise<void> | void;
}

export interface UiPanelPageTab {
  readonly id: string;
  readonly pageId: string;
  readonly title: string;
  readonly usePageTitle?: boolean;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface UiWorkbenchContext {
  readonly theme: UiThemeMode;
  readonly rawMode: boolean;
  readonly activeActorId: string | null;
  readonly activeProjection: SessionProjection | null;
  readonly sessions: ReadonlyArray<SessionSummary>;
  readonly markdown: UiMarkdownService;
  openPanel(
    pageId: string,
    title?: string,
    params?: Readonly<Record<string, unknown>>,
  ): string;
  closePanel(tabId: string): void;
  selectSession?(actorId: string): Promise<void> | void;
  createSession?(prompt?: string): Promise<void> | void;
  toggleRawMode?(): void;
}

export interface UiPanelPageRegistration {
  readonly id: string;
  readonly title: string;
  readonly localizeTitle?: (locale: string) => string;
  readonly icon?: ReactNode;
  readonly multiInstance?: boolean;
  readonly minWidth?: number;
  readonly preferredWidth?: number;
  readonly priority?: number;
  render(tab: UiPanelPageTab, ctx: UiWorkbenchContext): ReactNode;
}

export interface UiSidebarSectionRegistration {
  readonly id: string;
  readonly title: string;
  readonly localizeTitle?: (locale: string) => string;
  readonly order?: number;
  readonly priority?: number;
  render(ctx: UiWorkbenchContext): ReactNode;
}

export interface UiRailActionRegistration {
  readonly id: string;
  readonly label: string;
  readonly localizeLabel?: (locale: string) => string;
  readonly icon?: ReactNode;
  readonly order?: number;
  onSelect(ctx: UiWorkbenchContext): Promise<void> | void;
}

export interface UiShellRenderProps {
  readonly projection: SessionProjection | null;
  readonly sessions?: ReadonlyArray<SessionSummary>;
  readonly registry: UiExtensionRegistry;
  readonly theme: UiThemeMode;
  readonly rawMode: boolean;
  readonly markdown: UiMarkdownService;
  readonly onSend?: (text: string) => Promise<void> | void;
  readonly onSteer?: (text: string) => Promise<void> | void;
  readonly onCancel?: () => Promise<void> | void;
  readonly onSelectSession?: (actorId: string) => Promise<void> | void;
  readonly onCreateSession?: (prompt?: string) => Promise<void> | void;
  readonly onToggleRawMode?: () => void;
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

export interface UiExtensionApi {
  registerRenderer(reg: UiRendererRegistration): void;
  registerTheme(override: UiThemeOverride): void;
  registerProtocolTraits?(protocol: string, traits: ReadonlyArray<string>): void;
  registerCommand?(cmd: UiExtensionCommand): void;
  registerMarkdownRenderer?(reg: UiMarkdownRendererRegistration): void;
  registerCodeFenceRenderer?(reg: UiCodeFenceRendererRegistration): void;
  registerPanelPage?(reg: UiPanelPageRegistration): void;
  registerSidebarSection?(reg: UiSidebarSectionRegistration): void;
  registerRailAction?(reg: UiRailActionRegistration): void;
  registerShell?(reg: UiShellRegistration): void;
  registerWorkbenchStage?(reg: UiWorkbenchStageRegistration): void;
}

export interface UiExtension {
  readonly name: string;
  readonly order?: number;
  readonly theme?: UiThemeOverride;
  register(api: UiExtensionApi): void;
}

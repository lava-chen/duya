import type { ReactNode } from "react";
import type { UiThemeMode } from "@duya/ui";
import type { ConversationToolResultEntry, PendingInteraction, UiWidgetPayload } from "../../protocol.js";
import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import type { EphemeralCallState } from "../../presentation/projection.js";
export type { EphemeralCallState, EphemeralToolCall as EphemeralToolCallState } from "../../presentation/projection.js";
export type { UiThemeMode } from "@duya/ui";

export type RendererTier = "user" | "protocol" | "trait" | "raw";

export interface UiMarkdownRenderProps {
  readonly source: string;
  readonly streaming?: boolean;
  readonly baseDirectory?: string | null;
  readonly resolveFileLink?: (href: string) => (() => void) | null | undefined;
  readonly allowArtifacts?: boolean;
  readonly renderArtifact?: (href: string, label: string, image: boolean, standalone?: boolean) => ReactNode;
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
}

export interface UiExtensionApi {
  registerRenderer(reg: UiRendererRegistration): void;
  registerProtocolTraits?(protocol: string, traits: ReadonlyArray<string>): void;
  registerCommand?(cmd: UiExtensionCommand): void;
  registerMarkdownRenderer?(reg: UiMarkdownRendererRegistration): void;
  registerCodeFenceRenderer?(reg: UiCodeFenceRendererRegistration): void;
}

export interface UiExtension {
  readonly name: string;
  readonly order?: number;
  register(api: UiExtensionApi): void;
}

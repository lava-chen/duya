/**
 * Standard Interaction & UI Primitives Trait.
 *
 * Strictly browser-safe: imports only `../protocol.js` and `@duya-ai/protocol` types.
 * Provides generic UI slot events (`ui.widget`, `ui.status`, `ui.notify`) and
 * opaque interaction suspend/resume contracts so extensions never require core changes.
 */

import type { JsonValue } from "@duya-ai/protocol";
import type { CommonEntryEnvelope } from "../protocol.js";

export const INTERACTION_TRAIT_ID = "duya.interaction/v1" as const;

export const UI_EVENTS = {
  WIDGET: "ui.widget",
  STATUS: "ui.status",
  NOTIFY: "ui.notify",
  INTERACTION_REQUESTED: "ui.interaction_requested",
} as const;

export type UiWidgetPlacement = "aboveEditor" | "belowEditor";

export interface UiWidgetPayload {
  key: string;
  placement?: UiWidgetPlacement;
  content: string[] | JsonValue | null;
}

export interface UiStatusPayload {
  key: string;
  text: string | null;
}

export interface UiNotifyPayload {
  message: string;
  level?: "info" | "warning" | "error";
}

export interface PendingInteraction {
  id: string;
  uiKind: string;
  assistantEntryId: string;
  toolCallId: string;
  toolName: string;
  payload: JsonValue;
  background?: true;
}

export interface InteractionRequestedEntry extends CommonEntryEnvelope {
  kind: "interaction.requested";
  assistantEntryId?: string;
  id: string;
  uiKind: string;
  toolCallId: string;
  toolName: string;
  payload: JsonValue;
  background?: true;
}

/** Closes a background request independently of the original tool receipt. */
export interface BackgroundInteractionResolvedEntry extends CommonEntryEnvelope {
  kind: "interaction.resolved";
  id: string;
  background: true;
}

export interface InteractionResponsePayload {
  kind: "interaction_response";
  id: string;
  value: JsonValue;
  cancelled?: boolean;
}

export function isInteractionRequestedEntry(
  data: unknown,
): data is InteractionRequestedEntry {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const rec = data as Record<string, unknown>;
  return (
    rec.kind === "interaction.requested" &&
    typeof rec.id === "string" &&
    typeof rec.uiKind === "string" &&
    typeof rec.toolCallId === "string" &&
    typeof rec.toolName === "string"
  );
}

export function isInteractionResponsePayload(
  data: unknown,
): data is InteractionResponsePayload {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const rec = data as Record<string, unknown>;
  return (
    rec.kind === "interaction_response" &&
    typeof rec.id === "string" &&
    "value" in rec
  );
}

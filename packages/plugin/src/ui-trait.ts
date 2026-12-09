import type { JsonValue } from "@duya-ai/protocol";

/**
 * Standard Interaction & UI Primitives Trait (`duya.interaction/v1`).
 *
 * Generic UI slot events and opaque interaction suspend/resume contracts, so
 * agents never require host changes to render their own widgets, statuses and
 * interactions. Because this is a shared trait rather than an agent protocol,
 * the host owns its projection and no client needs to import an agent.
 */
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

/**
 * Applies one `ui.widget` or `ui.status` ephemeral push to a projection.
 *
 * Returns the same reference when the push is not a UI slot event, so callers
 * can chain it without allocating for unrelated topics.
 */
export function applyUiSlotPush<
  S extends { widgetsByKey: Record<string, UiWidgetPayload>; statusesByKey: Record<string, string> },
>(
  state: S,
  topic: string,
  payload: unknown,
): S {
  if (topic !== UI_EVENTS.WIDGET && topic !== UI_EVENTS.STATUS) return state;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return state;
  const obj = payload as Record<string, unknown>;
  const key = typeof obj.key === "string" ? obj.key : "";
  if (!key) return state;

  if (topic === UI_EVENTS.WIDGET) {
    const next = { ...state.widgetsByKey };
    if (obj.content === null || obj.content === undefined) {
      delete next[key];
    } else {
      const placement =
        obj.placement === "aboveEditor" || obj.placement === "belowEditor" ? obj.placement : undefined;
      next[key] = {
        key,
        ...(placement ? { placement } : {}),
        content: obj.content as UiWidgetPayload["content"],
      };
    }
    return { ...state, widgetsByKey: next };
  }

  const next = { ...state.statusesByKey };
  if (typeof obj.text !== "string" || obj.text.length === 0) delete next[key];
  else next[key] = obj.text;
  return { ...state, statusesByKey: next };
}

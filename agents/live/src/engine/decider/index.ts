import type { JsonValue } from "@duya-ai/protocol";
import type {
  ExecutionFence,
  HudUpdateArgs,
  SemanticActionArgs,
  SessionScope,
  WorldStateSnapshot,
} from "../../protocol/index.js";
import { classifySemanticIntent } from "../safety.js";
import type { RealtimeToolCall } from "../realtime/types.js";

export type LocalReflexAction =
  | { readonly kind: "preempt_stop" }
  | { readonly kind: "clear_ink" };

export interface MappedDesktopToolCall {
  readonly resource: "/ext/desktop/hud" | "/ext/desktop/semantic" | "/ext/desktop/sensitive";
  readonly action: "update" | "execute";
  readonly args: JsonValue;
  readonly sideEffect: true;
  readonly escalatedReason?: string;
}

/**
 * Tier-0 deterministic local reflex matcher for instant user commands
 * without waiting for cloud model round-trip.
 */
export function matchLocalReflex(text: string): LocalReflexAction | null {
  const normalized = text.trim().toLowerCase();
  if (/^(stop|cancel|abort|halt|停|停止|取消)$/i.test(normalized)) {
    return { kind: "preempt_stop" };
  }
  if (/^(clear\s+ink|clear\s+overlay|清除)$/i.test(normalized)) {
    return { kind: "clear_ink" };
  }
  return null;
}

/**
 * Deterministic safety gate & resource router for `NON_BLOCKING` Realtime tool calls.
 * Sensitive or unverified actions are forced onto `/ext/desktop/sensitive` (`AwaitingTrap`).
 */
export function routeRealtimeToolCall(input: {
  readonly call: RealtimeToolCall;
  readonly fence: ExecutionFence;
  readonly scope: SessionScope;
  readonly latestSnapshot?: WorldStateSnapshot;
}): MappedDesktopToolCall {
  const { call, fence, scope, latestSnapshot } = input;
  const args = call.args;

  if (call.name === "ink_annotate") {
    const x = typeof args.x === "number" ? Math.round(args.x) : 48;
    const y = typeof args.y === "number" ? Math.round(args.y) : 96;
    const w = typeof args.w === "number" ? Math.round(args.w) : undefined;
    const h = typeof args.h === "number" ? Math.round(args.h) : undefined;
    const hudArgs: HudUpdateArgs = {
      session_id: fence.session_id,
      badge: "acting",
      ...(w !== undefined && h !== undefined ? { highlight_box: [x, y, w, h] } : {}),
      ...(typeof args.text === "string"
        ? { ink_text: args.text, ink_xy: [x, y] }
        : typeof args.label === "string"
          ? { ink_text: args.label, ink_xy: [x, y] }
          : {}),
      ...(typeof args.ttl_ms === "number" ? { ttl_ms: Math.round(args.ttl_ms) } : { ttl_ms: 4000 }),
    };
    return {
      resource: "/ext/desktop/hud",
      action: "update",
      args: hudArgs as unknown as JsonValue,
      sideEffect: true,
    };
  }

  if (call.name === "desktop_sensitive_action") {
    const x = typeof args.x === "number" ? Math.round(args.x) : undefined;
    const y = typeof args.y === "number" ? Math.round(args.y) : undefined;
    const semArgs: SemanticActionArgs = {
      fence,
      action: typeof args.text === "string" ? "type_text" : "click",
      ...(x !== undefined && y !== undefined ? { target_point: [x, y] } : {}),
      ...(typeof args.text === "string" ? { text: args.text } : {}),
    };
    return {
      resource: "/ext/desktop/sensitive",
      action: "execute",
      args: semArgs as unknown as JsonValue,
      sideEffect: true,
      escalatedReason:
        typeof args.action_summary === "string"
          ? args.action_summary
          : "Explicit sensitive desktop action",
    };
  }

  let semArgs: SemanticActionArgs;
  switch (call.name) {
    case "desktop_click": {
      const x = typeof args.x === "number" ? Math.round(args.x) : 0;
      const y = typeof args.y === "number" ? Math.round(args.y) : 0;
      const action = args.double_click === true
        ? "double_click"
        : args.button === "right"
          ? "right_click"
          : "click";
      semArgs = { fence, action, target_point: [x, y] };
      break;
    }
    case "desktop_type": {
      semArgs = {
        fence,
        action: "type_text",
        text: typeof args.text === "string" ? args.text : "",
      };
      break;
    }
    case "desktop_press_keys": {
      const keys = Array.isArray(args.keys)
        ? args.keys.filter((k: unknown): k is string => typeof k === "string")
        : [];
      semArgs = { fence, action: "press_keys", keys };
      break;
    }
    case "desktop_scroll": {
      const x = typeof args.x === "number" ? Math.round(args.x) : 0;
      const y = typeof args.y === "number" ? Math.round(args.y) : 0;
      const dx = typeof args.delta_x === "number" ? Math.round(args.delta_x) : 0;
      const dy = typeof args.delta_y === "number" ? Math.round(args.delta_y) : -120;
      semArgs = {
        fence,
        action: "scroll",
        target_point: [x, y],
        scroll_delta: [dx, dy],
      };
      break;
    }
    default: {
      semArgs = { fence, action: "focus" };
      break;
    }
  }

  if (latestSnapshot) {
    const verdict = classifySemanticIntent({
      scope,
      snapshot: latestSnapshot,
      action: semArgs,
    });
    if (verdict.level !== "safe") {
      return {
        resource: "/ext/desktop/sensitive",
        action: "execute",
        args: semArgs as unknown as JsonValue,
        sideEffect: true,
        escalatedReason: verdict.reason,
      };
    }
  } else if (scope.allowed_regions.length === 0) {
    return {
      resource: "/ext/desktop/sensitive",
      action: "execute",
      args: semArgs as unknown as JsonValue,
      sideEffect: true,
      escalatedReason: "No verified snapshot or region scope available",
    };
  }

  return {
    resource: "/ext/desktop/semantic",
    action: "execute",
    args: semArgs as unknown as JsonValue,
    sideEffect: true,
  };
}

/**
 * Serialized NON_BLOCKING execution queue tagged with `goalVersion`.
 */
export class NonBlockingToolQueue {
  private tail: Promise<void> = Promise.resolve();
  private activeGoalVersion = 0;

  bumpGoalVersion(): number {
    this.activeGoalVersion += 1;
    return this.activeGoalVersion;
  }

  get goalVersion(): number {
    return this.activeGoalVersion;
  }

  enqueue(goalVersion: number, fn: () => Promise<void>): Promise<void> {
    this.tail = this.tail
      .then(async () => {
        if (goalVersion !== this.activeGoalVersion) return;
        await fn();
      })
      .catch(() => {});
    return this.tail;
  }
}

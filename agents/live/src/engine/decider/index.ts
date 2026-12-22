import type { JsonValue } from "@duya-ai/protocol";
import {
  DisplaySwitchArgsSchema,
  OverlayAnnotationOpSchema,
  OverlayShapeKindSchema,
  PointerMotionProfileSchema,
  StreamPhaseSchema,
  VirtualCursorArgsSchema,
  VirtualCursorStateSchema,
  type ExecutionFence,
  type HudUpdateArgs,
  type RegionRect,
  type SemanticActionArgs,
  type SessionScope,
  type WorldStateSnapshot,
} from "../../protocol/index.js";
import { classifySemanticIntent } from "../safety.js";
import type { RealtimeToolCall } from "../realtime/types.js";

export type LocalReflexAction =
  | { readonly kind: "preempt_stop" }
  | { readonly kind: "clear_ink" };

export interface MappedDesktopToolCall {
  readonly resource:
    | "/ext/desktop/hud"
    | "/ext/desktop/semantic"
    | "/ext/desktop/sensitive"
    | "/ext/desktop/display";
  readonly action: "update" | "execute" | "switch" | "annotate" | "cursor";
  readonly args: JsonValue;
  readonly sideEffect: true;
  readonly escalatedReason?: string;
}

function parsePointTuple(value: unknown): [number, number] | undefined {
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    typeof value[1] === "number" &&
    Number.isFinite(value[1])
  ) {
    return [Math.round(value[0]), Math.round(value[1])];
  }
  return undefined;
}

function parsePointList(value: unknown): Array<[number, number]> {
  if (!Array.isArray(value)) return [];
  const points: Array<[number, number]> = [];
  for (const item of value) {
    const pt = parsePointTuple(item);
    if (pt) points.push(pt);
  }
  return points;
}

function parseBboxTuple(value: unknown): [number, number, number, number] | undefined {
  if (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return [
      Math.round(value[0] as number),
      Math.round(value[1] as number),
      Math.round(value[2] as number),
      Math.round(value[3] as number),
    ];
  }
  return undefined;
}

function pointInAnyRegion(
  point: readonly [number, number],
  regions: readonly RegionRect[],
): boolean {
  return regions.some(
    (r) =>
      point[0] >= r.x &&
      point[0] < r.x + r.w &&
      point[1] >= r.y &&
      point[1] < r.y + r.h,
  );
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

  if (call.name === "overlay_annotate") {
    const phaseParsed = StreamPhaseSchema.safeParse(args.phase);
    const shapeParsed = OverlayShapeKindSchema.safeParse(args.shape);
    const rawAnnotation = {
      annotation_id:
        typeof args.annotation_id === "string" && args.annotation_id.length > 0
          ? args.annotation_id
          : call.id,
      phase: phaseParsed.success ? phaseParsed.data : "ready",
      shape: shapeParsed.success ? shapeParsed.data : "rect",
      points: parsePointList(args.points),
      ...(parseBboxTuple(args.bbox) ? { bbox: parseBboxTuple(args.bbox) } : {}),
      ...(typeof args.label === "string" ? { label: args.label } : {}),
      ...(typeof args.color_hex === "string" ? { color_hex: args.color_hex } : {}),
      ...(typeof args.ttl_ms === "number" && Number.isFinite(args.ttl_ms) && args.ttl_ms >= 0
        ? { ttl_ms: Math.round(args.ttl_ms) }
        : {}),
      dismissible: typeof args.dismissible === "boolean" ? args.dismissible : false,
    };
    const annotation = OverlayAnnotationOpSchema.parse(rawAnnotation);
    return {
      resource: "/ext/desktop/hud",
      action: "annotate",
      args: {
        session_id: fence.session_id,
        annotation,
      } as unknown as JsonValue,
      sideEffect: true,
    };
  }

  if (call.name === "overlay_cursor") {
    const stateParsed = VirtualCursorStateSchema.safeParse(args.state);
    const cursorArgs = VirtualCursorArgsSchema.parse({
      session_id: fence.session_id,
      state: stateParsed.success ? stateParsed.data : "acting",
      x: typeof args.x === "number" && Number.isFinite(args.x) ? args.x : 0,
      y: typeof args.y === "number" && Number.isFinite(args.y) ? args.y : 0,
      trail: parsePointList(args.trail),
      visible: typeof args.visible === "boolean" ? args.visible : true,
    });
    return {
      resource: "/ext/desktop/hud",
      action: "cursor",
      args: cursorArgs as unknown as JsonValue,
      sideEffect: true,
    };
  }

  if (call.name === "desktop_switch_display") {
    const stitchedPoint = parsePointTuple(args.stitched_point);
    const switchArgs = DisplaySwitchArgsSchema.parse({
      session_id: fence.session_id,
      ...(typeof args.display_id === "string" && args.display_id.length > 0
        ? { display_id: args.display_id }
        : {}),
      ...(stitchedPoint && stitchedPoint[0] >= 0 && stitchedPoint[1] >= 0
        ? { stitched_point: stitchedPoint }
        : {}),
    });
    return {
      resource: "/ext/desktop/display",
      action: "switch",
      args: switchArgs as unknown as JsonValue,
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
    case "desktop_move_pointer": {
      const targetPoint =
        typeof args.x === "number" && typeof args.y === "number"
          ? ([Math.round(args.x), Math.round(args.y)] as [number, number])
          : parsePointTuple(args.target_point);
      const motionParsed = PointerMotionProfileSchema.safeParse(args.motion);
      semArgs = {
        fence,
        action: "move_pointer",
        ...(targetPoint ? { target_point: targetPoint } : {}),
        ...(motionParsed.success ? { motion: motionParsed.data } : {}),
        ...(typeof args.display_id === "string" ? { display_id: args.display_id } : {}),
      };
      break;
    }
    case "desktop_drag": {
      const fromPoint = parsePointTuple(args.from) ?? parsePointTuple(args.target_point);
      const toPoint = parsePointTuple(args.to) ?? parsePointTuple(args.drag_end_point);
      const motionParsed = PointerMotionProfileSchema.safeParse(args.motion);
      semArgs = {
        fence,
        action: "drag",
        ...(fromPoint ? { target_point: fromPoint } : {}),
        ...(toPoint ? { drag_end_point: toPoint } : {}),
        ...(typeof args.button === "string" ? { button: args.button } : {}),
        ...(motionParsed.success ? { motion: motionParsed.data } : {}),
        ...(typeof args.display_id === "string" ? { display_id: args.display_id } : {}),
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
    if (semArgs.action === "drag") {
      if (!semArgs.drag_end_point) {
        return {
          resource: "/ext/desktop/sensitive",
          action: "execute",
          args: semArgs as unknown as JsonValue,
          sideEffect: true,
          escalatedReason: "Drag end point is missing or unverified (fail-closed)",
        };
      }
      const endVerdict = classifySemanticIntent({
        scope,
        snapshot: latestSnapshot,
        action: {
          ...semArgs,
          target_element_id: undefined,
          target_point: semArgs.drag_end_point,
        },
      });
      if (endVerdict.level !== "safe") {
        return {
          resource: "/ext/desktop/sensitive",
          action: "execute",
          args: semArgs as unknown as JsonValue,
          sideEffect: true,
          escalatedReason: `Drag end point: ${endVerdict.reason}`,
        };
      }
    }
  } else if (scope.allowed_regions.length === 0) {
    return {
      resource: "/ext/desktop/sensitive",
      action: "execute",
      args: semArgs as unknown as JsonValue,
      sideEffect: true,
      escalatedReason: "No verified snapshot or region scope available",
    };
  } else if (semArgs.action === "drag") {
    if (
      !semArgs.target_point ||
      !semArgs.drag_end_point ||
      !pointInAnyRegion(semArgs.target_point, scope.allowed_regions) ||
      !pointInAnyRegion(semArgs.drag_end_point, scope.allowed_regions)
    ) {
      return {
        resource: "/ext/desktop/sensitive",
        action: "execute",
        args: semArgs as unknown as JsonValue,
        sideEffect: true,
        escalatedReason: "Drag start or end point is unverified or outside allowed_regions",
      };
    }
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

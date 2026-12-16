// Dexter protocol subset pinned to Steelman-Labs/dexter d0599e341ebfc1e4327d3c1020105bc5c9c7f20e.
// Prediction only. This module has no authority or mechanism to execute input.
import { decode, encode } from "@msgpack/msgpack";

export const DEXTER_UPSTREAM_COMMIT = "d0599e341ebfc1e4327d3c1020105bc5c9c7f20e";
export const DEXTER_PROTOCOL_VERSION = 106;
const MAX_WIRE_BYTES = 4 * 1024 * 1024;

export interface DexterRect { x: number; y: number; w: number; h: number }
export type DexterRow = readonly [number, number, number, number, number];

export type Outbound =
  | { type: "config"; protocol_version: 106; package_version: string; platform: "linux" | "macos" | "windows"; features: [] }
  | { type: "view"; display: DexterRect; wanted: DexterRect }
  | { type: "warmup"; frame: Uint8Array }
  | { type: "session_begin" | "session_end"; session_id: string }
  | { type: "instruction"; session_id: string; text: string; frame_id: number }
  | { type: "obs"; session_id: string; frame: Uint8Array | null; state: DexterRow; frame_id: number; t: number; request: boolean }
  | { type: "keepalive" };

export type DexterActions = {
  type: "actions";
  session_id: string;
  rows: readonly DexterRow[];
  first_frame_id: number;
  read_frame_id: number;
  inference_ms: number;
  step_status?: "none" | "complete" | "impossible";
};

type Inbound =
  | { type: "server_config"; controlHz: number }
  | { type: "view_set"; capture: DexterRect }
  | { type: "view_refused" | "warmup_done" | "keepalive" }
  | { type: "session_ready" | "session_ended"; session_id: string }
  | { type: "obs_ack"; session_id: string; frame_id: number }
  | DexterActions;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const frameId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const positiveInt = (v: unknown): v is number => frameId(v) && v > 0;
export const sessionId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
export const validRow = (v: unknown): v is DexterRow => Array.isArray(v) && v.length === 5 && v.every(finite);
export function rect(v: unknown): v is DexterRect {
  return isRecord(v) && Number.isSafeInteger(v.x) && Number.isSafeInteger(v.y) && positiveInt(v.w) && positiveInt(v.h);
}
export function validJpeg(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array && v.length >= 4 && v.length <= MAX_WIRE_BYTES - 4096 &&
    v[0] === 255 && v[1] === 216 && v.at(-2) === 255 && v.at(-1) === 217;
}

export function pack(message: Outbound): Uint8Array {
  const payload = encode(message);
  if (payload.byteLength > MAX_WIRE_BYTES) throw new Error("Dexter frame exceeds the local size limit");
  return payload;
}

export function decodeDexterReply(payload: Uint8Array): Inbound {
  if (!(payload instanceof Uint8Array) || !payload.byteLength || payload.byteLength > MAX_WIRE_BYTES) {
    throw new Error("Invalid Dexter binary frame");
  }
  const value: unknown = decode(payload, {
    maxArrayLength: 512, maxMapLength: 32, maxBinLength: MAX_WIRE_BYTES,
    maxStrLength: 16_384, maxExtLength: 0,
  });
  if (isRecord(value)) {
    switch (value.type) {
      case "server_config": {
        const { image_schedule: image, play, combine, allowed_features: features } = value;
        if (value.protocol_version === DEXTER_PROTOCOL_VERSION && positiveInt(value.control_hz) &&
            isRecord(image) && positiveInt(image.request_stride) && positiveInt(image.images_per_request) &&
            positiveInt(image.image_stride) && typeof image.image_on_every_capture === "boolean" &&
            isRecord(play) && [play.button_threshold, play.cursor_deadzone, play.scroll_threshold, play.scroll_gain].every(finite) &&
            isRecord(combine) && typeof combine.name === "string" && ["play_to_end", "replace", "play_steps"].includes(combine.name) &&
            isRecord(combine.numbers) && Object.values(combine.numbers).every(finite) && Array.isArray(features) &&
            features.every((x) => typeof x === "string" && ["play_settings", "step_mode", "debug_data"].includes(x)) &&
            new Set(features).size === features.length && (value.model === undefined || typeof value.model === "string")) {
          return { type: "server_config", controlHz: value.control_hz };
        }
        break;
      }
      case "view_set": if (rect(value.capture)) return { type: "view_set", capture: value.capture }; break;
      case "view_refused": if (typeof value.reason === "string") return { type: value.type }; break;
      case "warmup_done":
      case "keepalive": return { type: value.type };
      case "session_ready":
      case "session_ended": if (sessionId(value.session_id)) return { type: value.type, session_id: value.session_id }; break;
      case "obs_ack": if (sessionId(value.session_id) && frameId(value.frame_id)) {
        return { type: value.type, session_id: value.session_id, frame_id: value.frame_id };
      } break;
      case "actions": {
        const { session_id, rows, first_frame_id, read_frame_id, inference_ms, step_status } = value;
        if (sessionId(session_id) && Array.isArray(rows) && rows.length > 0 && rows.every(validRow) &&
            frameId(first_frame_id) && frameId(read_frame_id) && first_frame_id > read_frame_id &&
            finite(inference_ms) && inference_ms >= 0 &&
            (step_status === undefined || step_status === "none" || step_status === "complete" || step_status === "impossible")) {
          return { type: "actions", session_id, rows, first_frame_id, read_frame_id, inference_ms, step_status };
        }
        break;
      }
    }
  }
  throw new Error("Invalid or unsupported Dexter v106 response");
}

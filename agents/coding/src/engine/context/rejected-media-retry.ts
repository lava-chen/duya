import { createHash } from "node:crypto";
import type { ContentBlock, ModelCompleteRequest } from "@duya/ai/schema";
import { hasThinkingPrefixBinding, stripUnverifiedThinking } from "./prefix-binding.js";
import { normalizeOutboundMedia } from "./outbound-media-normalizer.js";

export type MediaVerdict = "accepted" | "rejected";

export interface MediaVerdictRegistry {
  get(profile: string, fingerprint: string): MediaVerdict | undefined;
  set(profile: string, fingerprint: string, verdict: MediaVerdict): void;
}

const DEFAULT_MAX_ENTRIES = 2048;
const MAX_MEDIA_RETRIES = 3;
const SAMPLE_CHARS = 64 * 1024;
const OMITTED_MEDIA_PLACEHOLDER =
  "[Media omitted: rejected by model provider; original attachment remains in history]";

export function createMediaVerdictRegistry(maxEntries = DEFAULT_MAX_ENTRIES): MediaVerdictRegistry {
  const map = new Map<string, MediaVerdict>();
  const keyFor = (profile: string, fingerprint: string) => `${profile}:${fingerprint}`;
  return {
    get(profile, fingerprint) {
      const key = keyFor(profile, fingerprint);
      const value = map.get(key);
      if (value !== undefined) {
        map.delete(key);
        map.set(key, value);
      }
      return value;
    },
    set(profile, fingerprint, verdict) {
      const key = keyFor(profile, fingerprint);
      map.delete(key);
      map.set(key, verdict);
      if (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    },
  };
}

export const defaultMediaVerdictRegistry = createMediaVerdictRegistry();

const MEDIA_MIME_PREFIXES = ["image/", "video/", "audio/"];

export function isMediaBlock(block: ContentBlock): boolean {
  if (block.type === "image") return true;
  if (block.type === "blob_ref") {
    const mime = block.mimeType.toLowerCase();
    return mime === "application/pdf" || MEDIA_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
  }
  return false;
}

function sampleString(value: string): string {
  if (value.length <= SAMPLE_CHARS * 3) return value;
  const mid = Math.floor(value.length / 2 - SAMPLE_CHARS / 2);
  return `${value.slice(0, SAMPLE_CHARS)}|${value.slice(mid, mid + SAMPLE_CHARS)}|${value.slice(-SAMPLE_CHARS)}`;
}

export function fingerprintMediaBlock(block: ContentBlock): string | null {
  if (!isMediaBlock(block)) return null;
  if (block.type === "image") {
    const hash = createHash("sha256")
      .update(`image:${block.mimeType ?? ""}:${block.url.length}:`)
      .update(sampleString(block.url))
      .digest("hex")
      .slice(0, 24);
    return `img:${hash}`;
  }
  if (block.type === "blob_ref") {
    const base = block.sha256
      ? `blob:${block.mimeType}:${block.sha256}`
      : `blob:${block.mimeType}:${block.uri}:${block.bytes ?? ""}`;
    return createHash("sha256").update(base).digest("hex").slice(0, 24);
  }
  return null;
}

const EXCLUDED_ERROR_CODES = new Set([
  "CANCELLED",
  "MODEL_REPLY_LOOP",
  "RATE_LIMITED",
  "TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "INTERNAL_ERROR",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "FORBIDDEN",
]);

const MEDIA_ERROR_RE =
  /\b(image|media|video|audio|pdf|mime|base64|dimensions?|too many images|unsupported format|corrupt(?:ed)?|invalid_image)\b/i;

const INVALID_REQUEST_STATUS_RE = /\b400\b|\(2013\)|invalid[_\s-]?params?|invalid[_\s-]?request|bad[_\s-]?request/i;

export function isMediaRejectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const obj = error as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  if (typeof obj.code === "string" && EXCLUDED_ERROR_CODES.has(obj.code)) return false;
  const message = typeof obj.message === "string" ? obj.message : "";
  if (!MEDIA_ERROR_RE.test(message)) return false;
  const status = typeof obj.status === "number" ? obj.status : typeof obj.statusCode === "number" ? obj.statusCode : undefined;
  if (status === 400) return true;
  if (typeof obj.code === "string" && /invalid|bad_request|2013/i.test(obj.code)) return true;
  return INVALID_REQUEST_STATUS_RE.test(message);
}

interface MediaRef {
  messageIndex: number;
  blockIndex: number;
  fingerprint: string;
}

function listMediaRefs(request: ModelCompleteRequest): MediaRef[] {
  const refs: MediaRef[] = [];
  request.messages.forEach((message, messageIndex) => {
    message.content.forEach((block, blockIndex) => {
      const fingerprint = fingerprintMediaBlock(block);
      if (fingerprint) refs.push({ messageIndex, blockIndex, fingerprint });
    });
  });
  return refs;
}

function rewriteRequestMessages(
  request: ModelCompleteRequest,
  profile: string,
  omittedKeys: ReadonlySet<string>,
): ModelCompleteRequest {
  if (omittedKeys.size === 0) return request;
  let earliestModifiedMessage = Number.POSITIVE_INFINITY;
  const messages = request.messages.map((message, messageIndex) => {
    let changed = false;
    const content = message.content.map((block, blockIndex) => {
      if (!omittedKeys.has(`${messageIndex}:${blockIndex}`)) return block;
      changed = true;
      earliestModifiedMessage = Math.min(earliestModifiedMessage, messageIndex);
      return { type: "text" as const, text: OMITTED_MEDIA_PLACEHOLDER };
    });
    return changed ? { ...message, content } : message;
  });
  if (earliestModifiedMessage === Number.POSITIVE_INFINITY) return request;
  const hasAssistantAfter = messages.slice(earliestModifiedMessage + 1).some((msg) => msg.role === "assistant");
  const finalMessages =
    hasAssistantAfter && hasThinkingPrefixBinding(profile) ? stripUnverifiedThinking(messages) : messages;
  return { ...request, messages: finalMessages };
}

/**
 * Replaces media blocks already known to be rejected for `profile` in the
 * outbound request copy without mutating persisted history.
 */
export function applyRememberedMediaOmissions(
  request: ModelCompleteRequest,
  profile: string,
  registry: MediaVerdictRegistry = defaultMediaVerdictRegistry,
): { request: ModelCompleteRequest; omittedFingerprints: Set<string>; mediaRefs: MediaRef[] } {
  const mediaRefs = listMediaRefs(request);
  const omittedKeys = new Set<string>();
  const omittedFingerprints = new Set<string>();
  for (const ref of mediaRefs) {
    if (registry.get(profile, ref.fingerprint) === "rejected") {
      omittedKeys.add(`${ref.messageIndex}:${ref.blockIndex}`);
      omittedFingerprints.add(ref.fingerprint);
    }
  }
  return {
    request: rewriteRequestMessages(request, profile, omittedKeys),
    omittedFingerprints,
    mediaRefs,
  };
}

function buildOmissionLadder(
  refs: readonly MediaRef[],
  profile: string,
  registry: MediaVerdictRegistry,
  alreadyOmittedKeys: ReadonlySet<string>,
): Array<Array<MediaRef>> {
  const candidates = refs.filter(
    (ref) =>
      !alreadyOmittedKeys.has(`${ref.messageIndex}:${ref.blockIndex}`) &&
      registry.get(profile, ref.fingerprint) !== "accepted",
  );
  if (candidates.length === 0) return [];
  const newest = candidates[candidates.length - 1]!;
  const rung1 = [newest];
  const rung2 = candidates.filter((ref) => ref.messageIndex === newest.messageIndex);
  const rung3 = candidates;
  const ladder: Array<Array<MediaRef>> = [];
  const seen = new Set<string>();
  for (const rung of [rung1, rung2, rung3]) {
    if (rung.length === 0) continue;
    const signature = rung.map((ref) => `${ref.messageIndex}:${ref.blockIndex}`).join(",");
    if (seen.has(signature)) continue;
    seen.add(signature);
    ladder.push(rung);
    if (ladder.length >= MAX_MEDIA_RETRIES) break;
  }
  return ladder;
}

export interface MediaRetryInvokeOptions {
  registry?: MediaVerdictRegistry;
}

/**
 * Wraps a model invocation with bounded omission retries when the provider
 * rejects image/video/pdf media in the request history.
 */
export async function invokeModelWithMediaRetry<T>(
  invoke: (req: ModelCompleteRequest, attempt: number) => Promise<T>,
  profile: string,
  request: ModelCompleteRequest,
  options: MediaRetryInvokeOptions = {},
): Promise<T> {
  const registry = options.registry ?? defaultMediaVerdictRegistry;
  // Normalize orphan tool results and (for non-prefix-bound profiles) degenerate images upfront.
  const normalizedRequest = normalizeOutboundMedia(request, { profile }).request;
  const allRefs = listMediaRefs(normalizedRequest);
  if (allRefs.length === 0) return invoke(normalizedRequest, 0);

  const initialOmittedKeys = new Set<string>();
  for (const ref of allRefs) {
    if (registry.get(profile, ref.fingerprint) === "rejected") {
      initialOmittedKeys.add(`${ref.messageIndex}:${ref.blockIndex}`);
    }
  }

  let firstError: unknown;
  let ladder: Array<Array<MediaRef>> | undefined;
  const omittedKeys = new Set(initialOmittedKeys);
  const newlyOmittedFingerprints = new Set<string>();

  for (let attempt = 0; ; attempt++) {
    const outbound = rewriteRequestMessages(normalizedRequest, profile, omittedKeys);
    try {
      const result = await invoke(outbound, attempt);
      for (const ref of allRefs) {
        const key = `${ref.messageIndex}:${ref.blockIndex}`;
        if (!omittedKeys.has(key)) {
          registry.set(profile, ref.fingerprint, "accepted");
        } else if (newlyOmittedFingerprints.has(ref.fingerprint)) {
          registry.set(profile, ref.fingerprint, "rejected");
        }
      }
      return result;
    } catch (error) {
      if (attempt === 0) firstError = error;
      if (!isMediaRejectionError(error)) {
        throw attempt === 0 ? error : firstError;
      }
      ladder ??= buildOmissionLadder(allRefs, profile, registry, initialOmittedKeys);
      const rung = ladder[attempt];
      if (!rung) throw firstError;
      for (const ref of rung) {
        omittedKeys.add(`${ref.messageIndex}:${ref.blockIndex}`);
        newlyOmittedFingerprints.add(ref.fingerprint);
      }
    }
  }
}

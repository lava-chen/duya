import { requireModelEndpoint } from "../../transport/required-model-endpoint.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { JsonValue, ResourceDescriptor, UsageTotals, WireFrame } from "@duya-ai/protocol";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { AIError } from "../../core/errors.js";
import type { PromptCacheDiagnostics } from "../../usage/prompt-cache-diagnostics.js";
import type { ModelRuntime } from "../../runtime/model-runtime.js";
import type { ModelProfile } from "../../core/schema.js";
import type { ModelProfileConfig } from "../../catalog/legacy.js";
import type { ModelCompleteRequest, ModelStreamDelta } from "../../core/schema.js";
import { resolveLocalAttachments, type ModelAttachmentResolver } from "./local-attachment.js";
export { createPromptCacheDiagnostics } from "../../usage/prompt-cache-diagnostics.js";
export type { ModelAttachmentResolver } from "./local-attachment.js";

export interface StartModelProviderOptions {
  socketPath: string;
  profiles: Array<ModelProfileConfig | ModelProfile>;
  runtime?: ModelRuntime;
  /** Optional dynamic lookup invoked per request (used by Host workers for live reload). */
  resolveProfile?: (profileId: string) => ModelProfileConfig | ModelProfile | undefined;
  prefix?: string;
  fetchImpl?: typeof fetch;
  resolveAttachment?: ModelAttachmentResolver;
  promptCacheDiagnostics?: PromptCacheDiagnostics;
  /** Do not unlink another local provider when opening this socket. */
  preserveExistingSocket?: boolean;
}

export interface ModelProviderServerHandle {
  readonly socketPath: string;
  readonly prefix: string;
  descriptors(): ResourceDescriptor[];
  close(): Promise<void>;
}

function writeFrame(sock: net.Socket, frame: WireFrame): void {
  if (!sock.destroyed && sock.writable) {
    sock.write(`${JSON.stringify(frame)}\n`, () => {});
  }
}

function normalizePrefix(raw?: string): string {
  const base = raw ?? "/models/";
  return base.endsWith("/") ? base : `${base}/`;
}

function parseCompleteRequest(args: unknown): ModelCompleteRequest {
  const obj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  if (obj.messages !== undefined && !Array.isArray(obj.messages)) throw new AIError("invalid_request", "Invalid model messages");
  if (Array.isArray(obj.messages)) {
    const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
    const validBlock = (value: unknown): boolean => {
      if (!record(value) || typeof value.type !== "string") return false;
      switch (value.type) {
        case "text": return typeof value.text === "string";
        case "image": return typeof value.url === "string";
        case "blob_ref": return typeof value.uri === "string" && typeof value.mimeType === "string";
        case "thinking": return typeof value.text === "string";
        case "tool_use": return typeof value.id === "string" && typeof value.name === "string" && record(value.input);
        case "tool_result": return typeof value.toolUseId === "string" && typeof value.ok === "boolean" && typeof value.content === "string";
        case "opaque": return typeof value.provider === "string" && "payload" in value;
        default: return false;
      }
    };
    if (!obj.messages.every((message) => record(message) && (message.role === "user" || message.role === "assistant") && Array.isArray(message.content) && message.content.every(validBlock))) {
      throw new AIError("invalid_request", "Invalid model messages");
    }
    if (obj.tools !== undefined && (!Array.isArray(obj.tools) || !obj.tools.every((tool) => record(tool) && typeof tool.name === "string" && typeof tool.description === "string" && record(tool.inputSchema) && (tool.strict === undefined || typeof tool.strict === "boolean")))) {
      throw new AIError("invalid_request", "Invalid model tools");
    }
    if (obj.providerOptions !== undefined && !record(obj.providerOptions)) throw new AIError("invalid_request", "Invalid provider options");
    if (obj.reasoningEffort !== undefined && !["low", "medium", "high", "xhigh"].includes(String(obj.reasoningEffort))) throw new AIError("invalid_request", "Invalid reasoning effort");
    if (obj.system !== undefined && typeof obj.system !== "string" && !(Array.isArray(obj.system) && obj.system.every((part) => record(part) && typeof part.text === "string"))) throw new AIError("invalid_request", "Invalid system prompt");
    if (obj.maxTokens !== undefined && (typeof obj.maxTokens !== "number" || !Number.isInteger(obj.maxTokens) || obj.maxTokens < 0)) throw new AIError("invalid_request", "Invalid maxTokens");
    if (obj.temperature !== undefined && (typeof obj.temperature !== "number" || !Number.isFinite(obj.temperature))) throw new AIError("invalid_request", "Invalid temperature");
    if (obj.parallelToolCalls !== undefined && typeof obj.parallelToolCalls !== "boolean") throw new AIError("invalid_request", "Invalid parallelToolCalls");
    if (obj.toolChoice !== undefined && !(["auto", "none", "required"].includes(String(obj.toolChoice)) || (record(obj.toolChoice) && typeof obj.toolChoice.name === "string"))) throw new AIError("invalid_request", "Invalid toolChoice");
    return obj as unknown as ModelCompleteRequest;
  }
  const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
  return parseCompleteRequest({ ...obj, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] });
}

/**
 * Starts a Kernel-compatible UDS NDJSON ResourceProvider server exposing `/models/<profile>`.
 * This is the only file in `@duya/ai` that imports `@duya-ai/protocol` and Node networking.
 */
export async function startModelProviderServer(
  options: StartModelProviderOptions,
): Promise<ModelProviderServerHandle> {
  const prefix = normalizePrefix(options.prefix);
  const profileMap = new Map<string, ModelProfileConfig | ModelProfile>();
  for (const p of options.profiles) {
    profileMap.set(p.id, p);
  }

  if (!options.preserveExistingSocket) {
    try {
      fs.unlinkSync(options.socketPath);
    } catch {
      // Ignore when socket does not yet exist
    }
  }

  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    const inflight = new Map<string, AbortController>();

    sock.on("error", () => {
      for (const ac of inflight.values()) ac.abort();
      inflight.clear();
    });

    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;

        let frame: WireFrame;
        try {
          frame = JSON.parse(line) as WireFrame;
        } catch {
          continue;
        }
        if (frame.frame !== "call") continue;

        if (frame.op === "provider.cancel") {
          const payload = (frame.payload ?? {}) as { target_call_id?: string };
          if (payload.target_call_id) {
            inflight.get(payload.target_call_id)?.abort();
          }
          continue;
        }

        if (frame.op !== "provider.invoke") continue;

        const payload = (frame.payload ?? {}) as {
          actor_id?: string;
          resource?: string;
          action?: string;
          args?: unknown;
          required_model_endpoint?: unknown;
          stream?: boolean;
        };
        const resource = String(payload.resource ?? "");
        const action = String(payload.action ?? "");

        if (action !== "complete") {
          writeFrame(sock, {
            frame: "reply",
            id: frame.id,
            ok: false,
            result: null,
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: `unsupported model action: ${resource}:${action}`,
              retryable: false,
              details: null,
            },
          });
          continue;
        }

        const profileId = resource.startsWith(prefix) ? resource.slice(prefix.length) : resource;
        const profile = options.resolveProfile?.(profileId) ?? profileMap.get(profileId);
        if (!profile) {
          writeFrame(sock, {
            frame: "reply",
            id: frame.id,
            ok: false,
            result: null,
            error: {
              code: "RESOURCE_NOT_FOUND",
              message: `unknown model profile: ${profileId}`,
              retryable: false,
              details: null,
            },
          });
          continue;
        }

        const ac = new AbortController();
        inflight.set(frame.id, ac);
        const wantStream = Boolean(payload.stream);
        let chunkIndex = 0;

        const onDelta = (delta: ModelStreamDelta) => {
          if (!wantStream || ac.signal.aborted) return;
          writeFrame(sock, {
            frame: "push",
            kind: "delta",
            actor_id: "",
            call_id: frame.id,
            chunk_index: chunkIndex++,
            data: delta as unknown as JsonValue,
          });
        };

        // Use the authenticated invocation envelope, not caller-controlled model arguments.
        const sessionAffinityKey = typeof payload.actor_id === "string" && payload.actor_id.length > 0
          ? createHash("sha256").update("duya:model-cache:v1\0").update(payload.actor_id).digest("hex")
          : undefined;
        const callOptions = { signal: ac.signal, onDelta, fetchImpl: options.fetchImpl, sessionAffinityKey, promptCacheDiagnostics: options.promptCacheDiagnostics };
        const completion = Promise.resolve().then(async () => {
          const requiredModelEndpoint = payload.required_model_endpoint;
          if (requiredModelEndpoint !== undefined && typeof requiredModelEndpoint !== "string") {
            throw new AIError("invalid_request", "The required local model service endpoint is invalid");
          }
          const req = await resolveLocalAttachments(parseCompleteRequest(payload.args), payload.actor_id, options.resolveAttachment);
          // ModelProfileConfig also declares an optional providerId, so discriminate on accountId.
          if ("accountId" in profile) {
            if (!options.runtime) throw new AIError("auth_invalid", "Account-backed profiles require a Host runtime");
            return options.runtime.complete(profile, req, { ...callOptions, requiredModelEndpoint });
          }
          const adapter = profile.protocol === "anthropic" ? anthropicAdapter : openAiAdapter;
          const fetchImpl = requiredModelEndpoint === undefined ? options.fetchImpl
            : requireModelEndpoint(requiredModelEndpoint, profile.baseUrl, options.fetchImpl);
          return adapter.complete(profile, req, { ...callOptions, fetchImpl });
        });
        completion
          .then((response) => {
            inflight.delete(frame.id);
            const usage: UsageTotals = {
              input_tokens: response.usage.inputTokens + (response.usage.cacheReadTokens ?? 0) + (response.usage.cacheWriteTokens ?? 0),
              output_tokens: response.usage.outputTokens,
              cost_micros_usd: response.usage.costMicrosUsd ?? 0,
              invocations: 1,
              read_bytes: 0,
            };
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: true,
              result: {
                output: response as unknown as JsonValue,
                usage,
              },
              error: null,
            });
          })
          .catch((err: unknown) => {
            inflight.delete(frame.id);
            const aborted =
              ac.signal.aborted || (err instanceof Error && err.name === "AbortError");
            const retryable =
              !aborted && err instanceof AIError ? err.retryable : false;
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: false,
              result: null,
              error: {
                code: aborted ? "CANCELLED" : "DRIVER_ERROR",
                message: err instanceof AIError ? err.message : "Model request failed",
                retryable,
                details: err instanceof AIError ? { aiCode: err.code, retryAfterMs: err.retryAfterMs ?? null } : null,
              },
            });
          });
      }
    });

    sock.on("close", () => {
      for (const ac of inflight.values()) ac.abort();
      inflight.clear();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  return {
    socketPath: options.socketPath,
    prefix,
    descriptors(): ResourceDescriptor[] {
      return options.profiles.map((p) => ({
        resource: `${prefix}${p.id}`,
        action: "complete",
        description: "Model completion",
        args_schema: {
          type: "object",
          properties: {
            system: { type: "string" },
            messages: { type: "array" },
            tools: { type: "array" },
            maxTokens: { type: "integer" },
            temperature: { type: "number" },
          },
        },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      }));
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!options.preserveExistingSocket) {
        try {
          fs.unlinkSync(options.socketPath);
        } catch {
          // Ignore missing socket on close
        }
      }
    },
  };
}

// Versioned Windows private model worker wire. Separate from ordinary UDS;
// configure is a single snapshot from the authenticated native owner, not
// a file path, fallback selector, environment variable, or profile reread.
const PRIVATE_PROTOCOL_VERSION = 2;
const PRIVATE_FRAME_MAX = 4 * 1024 * 1024;
const PRIVATE_TOTAL_MAX = 16 * 1024 * 1024;
const PRIVATE_DELTA_MAX = 4096;
const PRIVATE_QUEUE_MAX = 4 * 1024 * 1024;

type PrivateSnapshot = Readonly<{
  resource: string;
  endpoint: string;
  profile: Readonly<ModelProfileConfig>;
}>;
type PrivateCall = {
  id: string;
  actorId: string;
  epoch: number;
  sequence: number;
  bytes: number;
  stream: boolean;
  cancel: AbortController;
};

const privateObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const privateId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const privateProfileId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 240 && value.split("/").every(part =>
    part !== "." && part !== ".." && /^[A-Za-z0-9_.:-]+$/.test(part));
const privateString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

/** Accept a minimal exact direct profile. Account-backed credentials,
 * attachments, dynamic paths/fallbacks and provider runtimes are deliberately
 * not admitted until the trusted host supplies their independent policy. */
function privateSnapshot(value: unknown): PrivateSnapshot {
  if (!privateObject(value) || Object.keys(value).length !== 4 ||
      value.protocol_version !== PRIVATE_PROTOCOL_VERSION ||
      typeof value.resource !== "string" || !privateString(value.required_model_endpoint, 2048) ||
      !privateObject(value.profile)) throw new Error("Invalid private profile snapshot");
  const raw = value.profile;
  const allowed = new Set(["id", "protocol", "upstreamModel", "baseUrl", "apiKey", "providerId"]);
  if (Object.keys(raw).some(key => !allowed.has(key)) || !privateProfileId(raw.id) ||
      (raw.protocol !== "openai" && raw.protocol !== "anthropic") ||
      !privateString(raw.upstreamModel, 240) || raw.baseUrl !== value.required_model_endpoint ||
      (raw.apiKey !== undefined && !privateString(raw.apiKey, 8192)) ||
      (raw.providerId !== undefined && !privateId(raw.providerId)) ||
      value.resource !== "/models/" + raw.id) throw new Error("Invalid private profile binding");
  // Checks canonical endpoint syntax and prevents redirection or routing
  // outside the exact configured origin/path at actual fetch time.
  requireModelEndpoint(value.required_model_endpoint, raw.baseUrl);
  const url = new URL(value.required_model_endpoint);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("Private model endpoint requires HTTPS or loopback HTTP");
  }
  const profile: ModelProfileConfig = Object.freeze({
    id: raw.id, protocol: raw.protocol, upstreamModel: raw.upstreamModel,
    baseUrl: value.required_model_endpoint,
    ...(typeof raw.apiKey === "string" ? { apiKey: raw.apiKey } : {}),
    ...(typeof raw.providerId === "string" ? { providerId: raw.providerId } : {}),
  });
  return Object.freeze({ resource: value.resource, endpoint: value.required_model_endpoint, profile });
}

function privateError(id: string, code: "CAPABILITY_DENIED" | "DRIVER_ERROR" | "CANCELLED" | "INVALID_ARGUMENT", message: string): WireFrame {
  return { frame: "reply", id, ok: false, result: null, error: { code, message, retryable: false, details: null } };
}

/**
 * Private-only NDJSON worker, exclusively on the native owner's inherited
 * anonymous stream. One configured profile and one admitted invocation at a
 * time. Every response delta and terminal receipt carries the exact supplied
 * actor, actor epoch, call ID and contiguous sequence. A broken stream is
 * receipt-unknown to the owner; it must not replay the request.
 */
export function startPrivateModelProviderWorker(transport: Duplex, options: { fetchImpl?: typeof fetch } = {}): Promise<void> {
  return new Promise<void>((resolve) => {
    let configured: PrivateSnapshot | undefined;
    let active: PrivateCall | undefined;
    let closed = false;
    let parts: Buffer[] = [];
    let pendingBytes = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });

    const close = () => {
      if (closed) return;
      closed = true;
      configured = undefined;
      active?.cancel.abort();
      active = undefined;
      parts = [];
      pendingBytes = 0;
      transport.destroy();
      resolve();
    };
    const write = (value: unknown, call?: PrivateCall): boolean => {
      if (closed || !transport.writable) return false;
      try {
        const bytes = Buffer.from(JSON.stringify(value) + "\n", "utf8");
        if (bytes.length > PRIVATE_FRAME_MAX || transport.writableLength + bytes.length > PRIVATE_QUEUE_MAX ||
            (call && call.bytes + bytes.length > PRIVATE_TOTAL_MAX)) {
          close();
          return false;
        }
        if (call) call.bytes += bytes.length;
        // A slow native reader may temporarily backpressure writes. The
        // bounded writable queue above makes overload fail closed rather
        // than accumulating unbounded model output in the worker.
        transport.write(bytes, error => { if (error) close(); });
        return true;
      } catch { close(); return false; }
    };
    const final = (call: PrivateCall, receipt: WireFrame) => {
      if (closed || active !== call) return;
      write({ protocol_version: PRIVATE_PROTOCOL_VERSION, call_id: call.id,
        actor_id: call.actorId, actor_epoch: call.epoch, sequence: call.sequence, kind: "final", receipt }, call);
      if (active === call) active = undefined;
    };
    const handle = (raw: unknown) => {
      if (!privateObject(raw) || raw.frame !== "call" || !privateId(raw.id) || typeof raw.op !== "string") {
        close(); return;
      }
      const id = raw.id, payload = raw.payload;
      if (!configured) {
        if (raw.op !== "provider.bridge.configure" || raw.epoch !== null) { close(); return; }
        try {
          configured = privateSnapshot(payload);
          write({ frame: "reply", id, ok: true, result: {
            protocol_version: PRIVATE_PROTOCOL_VERSION, resource: configured.resource,
          }, error: null } satisfies WireFrame);
        } catch { close(); }
        return;
      }
      if (raw.op === "provider.bridge.configure") { close(); return; }
      if (raw.op === "provider.cancel") {
        if (!active || !privateObject(payload) || raw.epoch !== active.epoch ||
            payload.target_call_id !== active.id || payload.actor_id !== active.actorId) { close(); return; }
        active.cancel.abort();
        return;
      }
      if (active) { close(); return; }
      if (raw.op === "provider.bridge.health" && raw.epoch === null) {
        write({ frame: "reply", id, ok: true, result: {
          protocol_version: PRIVATE_PROTOCOL_VERSION, resource: configured.resource,
        }, error: null } satisfies WireFrame);
        return;
      }
      if (raw.op !== "provider.invoke" || !privateObject(payload) || !privateId(payload.actor_id) ||
          typeof raw.epoch !== "number" || !Number.isSafeInteger(raw.epoch) || raw.epoch <= 0 ||
          typeof payload.stream !== "boolean") { close(); return; }

      const call: PrivateCall = { id, actorId: payload.actor_id, epoch: raw.epoch,
        sequence: 0, bytes: 0, stream: payload.stream, cancel: new AbortController() };
      active = call;
      const snapshot = configured;
      if (payload.resource !== snapshot.resource || payload.action !== "complete" ||
          payload.required_model_endpoint !== snapshot.endpoint) {
        final(call, privateError(id, "CAPABILITY_DENIED", "Private model route mismatch"));
        return;
      }
      const adapter = snapshot.profile.protocol === "anthropic" ? anthropicAdapter : openAiAdapter;
      const onDelta = (delta: ModelStreamDelta) => {
        if (!call.stream || call.cancel.signal.aborted || closed || active !== call) return;
        if (call.sequence >= PRIVATE_DELTA_MAX) { close(); return; }
        if (write({ protocol_version: PRIVATE_PROTOCOL_VERSION, call_id: call.id,
          actor_id: call.actorId, actor_epoch: call.epoch, sequence: call.sequence,
          kind: "delta", data: delta }, call)) call.sequence++;
      };
      void Promise.resolve().then(async () => {
        if (call.cancel.signal.aborted) throw new Error("cancelled before dispatch");
        const req = await resolveLocalAttachments(parseCompleteRequest(payload.args), call.actorId);
        const fetchImpl = requireModelEndpoint(snapshot.endpoint, snapshot.profile.baseUrl, options.fetchImpl);
        return adapter.complete(snapshot.profile, req, { signal: call.cancel.signal, onDelta, fetchImpl });
      }).then(response => {
        if (call.cancel.signal.aborted) {
          final(call, privateError(id, "CANCELLED", "Private model request cancelled"));
          return;
        }
        const usage: UsageTotals = {
          input_tokens: response.usage.inputTokens + (response.usage.cacheReadTokens ?? 0) + (response.usage.cacheWriteTokens ?? 0),
          output_tokens: response.usage.outputTokens,
          cost_micros_usd: response.usage.costMicrosUsd ?? 0, invocations: 1, read_bytes: 0,
        };
        final(call, { frame: "reply", id, ok: true, result: {
          output: response as unknown as JsonValue, usage,
        }, error: null });
      }).catch(() => {
        // Never echo an upstream body that may contain credential/model
        // metadata into the private control-plane receipt.
        final(call, privateError(id, call.cancel.signal.aborted ? "CANCELLED" : "DRIVER_ERROR",
          call.cancel.signal.aborted ? "Private model request cancelled" : "Private model request failed"));
      });
    };

    transport.on("data", (chunk: Buffer | string) => {
      if (closed) return;
      try {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        let start = 0;
        while (start < bytes.length && !closed) {
          const end = bytes.indexOf(10, start), stop = end < 0 ? bytes.length : end + 1;
          const part = bytes.subarray(start, stop);
          pendingBytes += part.length;
          if (pendingBytes > PRIVATE_FRAME_MAX) { close(); return; }
          parts.push(part);
          if (end >= 0) {
            const line = Buffer.concat(parts, pendingBytes);
            parts = [];
            pendingBytes = 0;
            handle(JSON.parse(decoder.decode(line)));
          }
          start = stop;
        }
      } catch { close(); }
    });
    transport.once("error", close);
    transport.once("end", close);
    transport.once("close", close);
  });
}

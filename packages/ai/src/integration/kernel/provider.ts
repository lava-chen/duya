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
}

export interface ModelProviderServerHandle {
  readonly socketPath: string;
  readonly prefix: string;
  descriptors(): ResourceDescriptor[];
  close(): Promise<void>;
}

function writeFrame(sock: Duplex, frame: WireFrame): void {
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

const PRIVATE_FRAME_LIMIT = 4 * 1024 * 1024; // duya_protocol::MAX_FRAME_BYTES

/**
 * Shared model dispatch for the Unix socket and the trusted parent's stdio.
 * privateStdio must only wrap an inherited, owned child channel, not a listener.
 */
export function createModelProviderStreamHandler(
  options: Omit<StartModelProviderOptions, "socketPath">,
  mode: "unix" | "private-stdio",
): (stream: Duplex) => void {
  const prefix = normalizePrefix(options.prefix);
  const profileMap = new Map(options.profiles.map((p) => [p.id, p]));
  const privateStdio = mode === "private-stdio";

  return (sock) => {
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
        if (privateStdio && Buffer.byteLength(line) > PRIVATE_FRAME_LIMIT) {
          sock.destroy();
          return;
        }
        if (!line.trim()) continue;

        let frame: WireFrame;
        try {
          frame = JSON.parse(line) as WireFrame;
        } catch {
          if (privateStdio) { sock.destroy(); return; }
          continue;
        }
        if (!frame || frame.frame !== "call" || (privateStdio && (typeof frame.id !== "string" || !frame.id))) {
          if (privateStdio) { sock.destroy(); return; }
          continue;
        }
        if (privateStdio && inflight.size > 0) {
          // The bridge owns a sequential, one-response channel.
          sock.destroy();
          return;
        }
        if (privateStdio && frame.op === "provider.bridge.health") {
          writeFrame(sock, {
            frame: "reply", id: frame.id, ok: true,
            result: { protocol_version: 1 }, error: null,
          });
          continue;
        }

        if (frame.op === "provider.cancel" && !privateStdio) {
          const payload = (frame.payload ?? {}) as { target_call_id?: string };
          if (payload.target_call_id) {
            inflight.get(payload.target_call_id)?.abort();
          }
          continue;
        }

        if (frame.op !== "provider.invoke") {
          if (privateStdio) { sock.destroy(); return; }
          continue;
        }

        const payload = (frame.payload ?? {}) as {
          actor_id?: string;
          resource?: string;
          action?: string;
          args?: unknown;
          required_model_endpoint?: unknown;
          stream?: boolean;
        };
        if (privateStdio && (payload.stream !== false
            || typeof payload.actor_id !== "string" || !payload.actor_id
            || typeof payload.resource !== "string" || !payload.resource.startsWith(prefix)
            || typeof payload.required_model_endpoint !== "string" || !payload.required_model_endpoint)) {
          writeFrame(sock, {
            frame: "reply", id: frame.id, ok: false, result: null,
            error: { code: "INVALID_ARGUMENT", message: "Invalid private model dispatch", retryable: false, details: null },
          });
          continue;
        }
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
      if (privateStdio && Buffer.byteLength(buf) > PRIVATE_FRAME_LIMIT) sock.destroy();
    });

    const abortAll = () => {
      for (const ac of inflight.values()) ac.abort();
      inflight.clear();
    };
    sock.on("close", abortAll);
    if (privateStdio) sock.on("end", abortAll);
  };
}

/** Starts a Kernel-compatible UDS NDJSON ResourceProvider server. */
export async function startModelProviderServer(
  options: StartModelProviderOptions,
): Promise<ModelProviderServerHandle> {
  const prefix = normalizePrefix(options.prefix);
  try {
    fs.unlinkSync(options.socketPath);
  } catch {
    // Ignore when socket does not yet exist
  }

  const server = net.createServer(createModelProviderStreamHandler(options, "unix"));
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
      try {
        fs.unlinkSync(options.socketPath);
      } catch {
        // Ignore missing socket on close
      }
    },
  };
}

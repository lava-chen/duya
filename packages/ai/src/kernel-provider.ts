import fs from "node:fs";
import net from "node:net";
import type { JsonValue, ResourceDescriptor, UsageTotals, WireFrame } from "@duya/protocol";
import { anthropicAdapter } from "./adapters/anthropic.js";
import { openAiAdapter } from "./adapters/openai.js";
import { AIError } from "./errors.js";
import type { ModelRuntime } from "./runtime.js";
import type { ModelProfile } from "./schema.js";
import type { ModelProfileConfig } from "./registry.js";
import type { ModelCompleteRequest, ModelStreamDelta } from "./schema.js";

export interface StartModelProviderOptions {
  socketPath: string;
  profiles: Array<ModelProfileConfig | ModelProfile>;
  runtime?: ModelRuntime;
  /** Optional dynamic lookup invoked per request (used by Host workers for live reload). */
  resolveProfile?: (profileId: string) => ModelProfileConfig | ModelProfile | undefined;
  prefix?: string;
  fetchImpl?: typeof fetch;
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
  if (Array.isArray(obj.messages)) {
    return obj as unknown as ModelCompleteRequest;
  }
  const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
  return {
    ...(typeof obj.system === "string" ? { system: obj.system } : {}),
    messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
    ...(typeof obj.maxTokens === "number" ? { maxTokens: obj.maxTokens } : {}),
    ...(typeof obj.temperature === "number" ? { temperature: obj.temperature } : {}),
  };
}

/**
 * Starts a Kernel-compatible UDS NDJSON ResourceProvider server exposing `/models/<profile>`.
 * This is the only file in `@duya/ai` that imports `@duya/protocol` and Node networking.
 */
export async function startModelProviderServer(
  options: StartModelProviderOptions,
): Promise<ModelProviderServerHandle> {
  const prefix = normalizePrefix(options.prefix);
  const profileMap = new Map<string, ModelProfileConfig | ModelProfile>();
  for (const p of options.profiles) {
    profileMap.set(p.id, p);
  }

  try {
    fs.unlinkSync(options.socketPath);
  } catch {
    // Ignore when socket does not yet exist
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
          resource?: string;
          action?: string;
          args?: unknown;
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

        const req = parseCompleteRequest(payload.args);
        const callOptions = { signal: ac.signal, onDelta, fetchImpl: options.fetchImpl };
        const completion = Promise.resolve().then(() => {
          if ("providerId" in profile) {
            if (!options.runtime) throw new AIError("auth_invalid", "Account-backed profiles require a Host runtime");
            return options.runtime.complete(profile, req, callOptions);
          }
          const adapter = profile.protocol === "anthropic" ? anthropicAdapter : openAiAdapter;
          return adapter.complete(profile, req, callOptions);
        });
        completion
          .then((response) => {
            inflight.delete(frame.id);
            const usage: UsageTotals = {
              input_tokens: response.usage.inputTokens,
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
      try {
        fs.unlinkSync(options.socketPath);
      } catch {
        // Ignore missing socket on close
      }
    },
  };
}

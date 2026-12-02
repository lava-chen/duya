import { resolveLegacyBuiltinModelSpec } from "../catalog/builtin.js";
import { fetchResponse, responseError, streamError } from "../errors.js";
import { estimateCostMicrosUsd, type ModelProfileConfig } from "../registry.js";
import type {
  ContentBlock,
  ModelCompleteRequest,
  ModelCompleteResponse,
  ModelStopReason,
  TokenUsage,
} from "../schema.js";
import { readSseEvents } from "./sse.js";
import {
  safeJsonParseObject,
  requestHeaders,
  type ModelAdapter,
  type ModelAdapterOptions,
} from "./types.js";

type AnthropicWireBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

function buildAnthropicMessages(
  req: ModelCompleteRequest,
): Array<{ role: "user" | "assistant"; content: AnthropicWireBlock[] }> {
  return req.messages.map((msg) => ({
    role: msg.role,
    content: msg.content.map((block): AnthropicWireBlock => {
      switch (block.type) {
        case "text":
          return { type: "text", text: block.text };
        case "thinking":
          if (block.redactedData !== undefined) return { type: "redacted_thinking", data: block.redactedData };
          return {
            type: "thinking",
            thinking: block.text,
            ...(block.signature !== undefined ? { signature: block.signature } : {}),
          };
        case "tool_use":
          return { type: "tool_use", id: block.id, name: block.name, input: block.input };
        case "tool_result":
          return {
            type: "tool_result",
            tool_use_id: block.toolUseId,
            content: block.content,
            is_error: !block.ok,
          };
      }
    }),
  }));
}

function mapStopReason(reason: string | null | undefined, hasToolUse: boolean): ModelStopReason {
  if (reason === "tool_use" || (hasToolUse && !reason)) return "tool_use";
  if (reason === "max_tokens") return "max_tokens";
  return "end_turn";
}

function buildAnthropicUsage(
  profile: ModelProfileConfig,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number | undefined,
  cacheWriteTokens: number | undefined,
  estimateCostFlag: boolean,
): TokenUsage {
  const costMicrosUsd = estimateCostFlag
    ? estimateCostMicrosUsd(
        profile,
        inputTokens,
        outputTokens,
        cacheReadTokens ?? 0,
        cacheWriteTokens ?? 0,
        resolveLegacyBuiltinModelSpec("anthropic", profile.upstreamModel).pricing,
      )
    : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costMicrosUsd !== undefined ? { costMicrosUsd } : {}),
  };
}

function resolveMessagesUrl(baseUrl?: string): string {
  const clean = (baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  return clean.endsWith("/v1") ? `${clean}/messages` : `${clean}/v1/messages`;
}

type ActiveBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string; signature: string }
  | { kind: "redacted"; data: string }
  | { kind: "tool_use"; id: string; name: string; inputJson: string; seededInput?: Record<string, unknown> };

function finalizeBlock(block: ActiveBlock): ContentBlock {
  switch (block.kind) {
    case "text":
      return { type: "text", text: block.text };
    case "redacted":
      return { type: "thinking", text: "", redactedData: block.data };
    case "thinking":
      return {
        type: "thinking",
        text: block.text,
        ...(block.signature ? { signature: block.signature } : {}),
      };
    case "tool_use":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.inputJson.trim()
          ? safeJsonParseObject(block.inputJson)
          : (block.seededInput ?? {}),
      };
  }
}

export const anthropicAdapter: ModelAdapter = {
  async complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse> {
    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const url = resolveMessagesUrl(profile.baseUrl);
    const body: Record<string, unknown> = {
      model: profile.upstreamModel,
      max_tokens: req.maxTokens ?? 4096,
      messages: buildAnthropicMessages(req),
      stream: true,
    };
    if (req.system) body.system = req.system;
    if (req.temperature != null) body.temperature = req.temperature;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (profile.apiKey) headers["x-api-key"] = profile.apiKey;

    const resp = await fetchResponse(fetchFn, url, {
      method: "POST",
      headers: requestHeaders(headers, opts?.headers),
      body: JSON.stringify(opts?.transformBody ? opts.transformBody(body, req) : body),
      signal: opts?.signal,
    });

    if (!resp.ok) {
      throw await responseError(resp);
    }

    const contentType = resp.headers.get("content-type") ?? "";
    if (!resp.body || contentType.includes("application/json")) {
      const json = (await resp.json()) as {
        content?: AnthropicWireBlock[];
        stop_reason?: string | null;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };
      const blocks: ContentBlock[] = [];
      for (const b of json.content ?? []) {
        if (b.type === "text") {
          blocks.push({ type: "text", text: b.text });
        } else if (b.type === "thinking") {
          blocks.push({
            type: "thinking",
            text: b.thinking,
            ...(b.signature ? { signature: b.signature } : {}),
          });
        } else if (b.type === "redacted_thinking") {
          blocks.push({ type: "thinking", text: "", redactedData: b.data });
        } else if (b.type === "tool_use") {
          blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
        }
      }
      const inputTokens = Number(json.usage?.input_tokens ?? 0);
      const outputTokens = Number(json.usage?.output_tokens ?? 0);
      return {
        content: blocks,
        stopReason: mapStopReason(
          json.stop_reason,
          blocks.some((b) => b.type === "tool_use"),
        ),
        usage: buildAnthropicUsage(
          profile,
          inputTokens,
          outputTokens,
          json.usage?.cache_read_input_tokens != null
            ? Number(json.usage.cache_read_input_tokens)
            : undefined,
          json.usage?.cache_creation_input_tokens != null
            ? Number(json.usage.cache_creation_input_tokens)
            : undefined,
          opts?.estimateCost !== false,
        ),
        model: profile.upstreamModel,
      };
    }

    const activeBlocks = new Map<number, ActiveBlock>();
    const finalizedBlocks = new Map<number, ContentBlock>();
    let finishReason: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens: number | undefined;
    let cacheWriteTokens: number | undefined;

    for await (const ev of readSseEvents(resp.body)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.type === "error") throw streamError(parsed.error);
      if (parsed.type === "message_start") {
        const msg = parsed.message as
          | {
              usage?: {
                input_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            }
          | undefined;
        if (msg?.usage) {
          if (msg.usage.input_tokens != null) inputTokens = Number(msg.usage.input_tokens);
          if (msg.usage.cache_read_input_tokens != null) {
            cacheReadTokens = Number(msg.usage.cache_read_input_tokens);
          }
          if (msg.usage.cache_creation_input_tokens != null) {
            cacheWriteTokens = Number(msg.usage.cache_creation_input_tokens);
          }
        }
      } else if (parsed.type === "content_block_start") {
        const idx = Number(parsed.index ?? 0);
        const cb = parsed.content_block as
          | {
              type?: string;
              data?: string;
              text?: string;
              thinking?: string;
              signature?: string;
              id?: string;
              name?: string;
              input?: Record<string, unknown>;
            }
          | undefined;
        if (!cb) continue;
        if (cb.type === "text") {
          activeBlocks.set(idx, { kind: "text", text: cb.text ?? "" });
        } else if (cb.type === "thinking") {
          activeBlocks.set(idx, {
            kind: "thinking",
            text: cb.thinking ?? "",
            signature: cb.signature ?? "",
          });
        } else if (cb.type === "redacted_thinking" && cb.data !== undefined) {
          activeBlocks.set(idx, { kind: "redacted", data: cb.data });
        } else if (cb.type === "tool_use") {
          const id = cb.id ?? `tool_${idx}`;
          const name = cb.name ?? "";
          activeBlocks.set(idx, {
            kind: "tool_use",
            id,
            name,
            inputJson: "",
            seededInput: cb.input,
          });
          if (name) {
            opts?.onDelta?.({
              type: "tool_call_delta",
              toolCallId: id,
              name,
              argsDelta: "",
            });
          }
        }
      } else if (parsed.type === "content_block_delta") {
        const idx = Number(parsed.index ?? 0);
        const delta = parsed.delta as
          | {
              type?: string;
              text?: string;
              thinking?: string;
              signature?: string;
              partial_json?: string;
            }
          | undefined;
        const active = activeBlocks.get(idx);
        if (!delta || !active) continue;

        if (delta.type === "text_delta" && active.kind === "text" && delta.text) {
          active.text += delta.text;
          opts?.onDelta?.({ type: "text_delta", text: delta.text });
        } else if (
          delta.type === "thinking_delta" &&
          active.kind === "thinking" &&
          delta.thinking
        ) {
          active.text += delta.thinking;
          opts?.onDelta?.({ type: "thinking_delta", text: delta.thinking });
        } else if (
          delta.type === "signature_delta" &&
          active.kind === "thinking" &&
          delta.signature
        ) {
          // R8: Accumulate signature_delta for multi-turn Anthropic thinking verification.
          active.signature += delta.signature;
          opts?.onDelta?.({ type: "signature_delta", signature: delta.signature });
        } else if (
          delta.type === "input_json_delta" &&
          active.kind === "tool_use" &&
          delta.partial_json != null
        ) {
          active.inputJson += delta.partial_json;
          opts?.onDelta?.({
            type: "tool_call_delta",
            toolCallId: active.id,
            argsDelta: delta.partial_json,
          });
        }
      } else if (parsed.type === "content_block_stop") {
        const idx = Number(parsed.index ?? 0);
        const active = activeBlocks.get(idx);
        if (active) {
          finalizedBlocks.set(idx, finalizeBlock(active));
          activeBlocks.delete(idx);
        }
      } else if (parsed.type === "message_delta") {
        const delta = parsed.delta as { stop_reason?: string | null } | undefined;
        const usage = parsed.usage as { output_tokens?: number } | undefined;
        if (delta?.stop_reason) finishReason = delta.stop_reason;
        if (usage?.output_tokens != null) outputTokens = Number(usage.output_tokens);
      }
    }

    for (const [idx, active] of activeBlocks.entries()) {
      finalizedBlocks.set(idx, finalizeBlock(active));
    }

    const blocks = [...finalizedBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => block);

    return {
      content: blocks,
      stopReason: mapStopReason(
        finishReason,
        blocks.some((b) => b.type === "tool_use"),
      ),
      usage: buildAnthropicUsage(
        profile,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        opts?.estimateCost !== false,
      ),
      model: profile.upstreamModel,
    };
  },
};

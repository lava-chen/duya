import { resolveLegacyBuiltinModelSpec } from "../../catalog/builtin.js";
import { AIError, fetchResponse, responseError, streamError } from "../../core/errors.js";
import { estimateCostMicrosUsd, type ModelProfileConfig } from "../../catalog/legacy.js";
import type {
  ContentBlock,
  ModelCompleteRequest,
  ModelCompleteResponse,
  ModelStopReason,
} from "../../core/schema.js";
import { readSseEvents } from "../../transport/sse.js";
import { tokenCounter } from "../../usage/prompt-usage.js";
import {
  safeJsonParseObject,
  imageSource,
  requestHeaders,
  type ModelAdapter,
  type ModelAdapterOptions,
} from "../shared/adapter.js";

type AnthropicCacheControl = { type: "ephemeral" };

const MAX_CACHE_BREAKPOINTS = 4;

function asWireRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Keep stable boundaries and the rolling tail when independent hints exceed the wire limit. */
function limitCacheBreakpoints(body: Record<string, unknown>): Record<string, unknown> {
  const toolHints: string[] = [];
  const systemHints: string[] = [];
  const messageHints: string[] = [];
  const record = (group: string[], key: string, value: unknown) => {
    if (asWireRecord(asWireRecord(value)?.cache_control)) group.push(key);
  };
  const tools = Array.isArray(body.tools) ? body.tools : undefined;
  const system = Array.isArray(body.system) ? body.system : undefined;
  const messages = Array.isArray(body.messages) ? body.messages : undefined;
  tools?.forEach((block, index) => record(toolHints, `t:${index}`, block));
  system?.forEach((block, index) => record(systemHints, `s:${index}`, block));
  messages?.forEach((message, index) => {
    const content = asWireRecord(message)?.content;
    if (Array.isArray(content)) content.forEach((block, blockIndex) => record(messageHints, `m:${index}:${blockIndex}`, block));
  });

  // A transform may opt in to automatic caching, which consumes one of the four slots.
  const limit = MAX_CACHE_BREAKPOINTS - Number(Boolean(asWireRecord(body.cache_control)));
  if (toolHints.length + systemHints.length + messageHints.length <= limit) return body;

  const keep = new Set<string>();
  // Keep the system prefix and rolling history even when individual tool/schema hints
  // are plentiful; the first message hint is the stable snapshot when one is present.
  // Keep the newest tool hint, the newest system hint, and the newest and
  // first message hints first. A later system breakpoint covers every earlier
  // system block, so dropping the first system hint does not lose the system
  // prefix itself; the snapshot (first message) is kept because it is the
  // entry a later request can still hit after the middle of the history was
  // masked or compacted.
  for (const key of [toolHints.at(-1), systemHints.at(-1), messageHints.at(-1), messageHints[0],
    ...[...systemHints].reverse(), ...[...messageHints].reverse(), ...[...toolHints].reverse()]) {
    if (key !== undefined && keep.size < limit) keep.add(key);
  }
  const trim = (key: string, value: unknown): unknown => {
    const block = asWireRecord(value);
    if (!block || !asWireRecord(block.cache_control) || keep.has(key)) return value;
    const { cache_control: _omitted, ...rest } = block;
    return rest;
  };
  return {
    ...body,
    ...(tools ? { tools: tools.map((value, index) => trim(`t:${index}`, value)) } : {}),
    ...(system ? { system: system.map((value, index) => trim(`s:${index}`, value)) } : {}),
    ...(messages ? { messages: messages.map((value, index) => {
      const message = asWireRecord(value);
      const content = message?.content;
      return Array.isArray(content) ? {
        ...message, content: content.map((block, blockIndex) => trim(`m:${index}:${blockIndex}`, block)),
      } : value;
    }) } : {}),
  };
}

type AnthropicWireBlock =
  | { type: "text"; text: string; cache_control?: AnthropicCacheControl }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean; cache_control?: AnthropicCacheControl }
  | Record<string, unknown>;

function toCacheControl(hint?: string): AnthropicCacheControl | undefined {
  return hint === "prefix_boundary" || hint === "ephemeral" ? { type: "ephemeral" } : undefined;
}

function isAnthropicThinkingBlock(provider?: string): boolean {
  return !provider || provider === "anthropic";
}

function buildAnthropicSystem(
  system: ModelCompleteRequest["system"],
): string | Array<{ type: "text"; text: string; cache_control?: AnthropicCacheControl }> | undefined {
  if (!system) return undefined;
  if (typeof system === "string") return system;
  const parts = system
    .filter((p) => p.text.length > 0)
    .map((p) => {
      const cc = toCacheControl(p.cacheHint);
      return {
        type: "text" as const,
        text: p.text,
        ...(cc ? { cache_control: cc } : {}),
      };
    });
  return parts.length > 0 ? parts : undefined;
}

function buildAnthropicMessages(
  req: ModelCompleteRequest,
): Array<{ role: "user" | "assistant"; content: AnthropicWireBlock[] }> {
  return req.messages.map((msg) => {
    const wireBlocks: AnthropicWireBlock[] = [];
    for (const block of msg.content) {
      switch (block.type) {
        case "text": {
          const cc = toCacheControl(block.cacheHint);
          wireBlocks.push({
            type: "text",
            text: block.text,
            ...(cc ? { cache_control: cc } : {}),
          });
          break;
        }
        case "image": {
          if (msg.role !== "user") throw new AIError("invalid_request", "Image input must be in a user message");
          const cc = toCacheControl(block.cacheHint);
          wireBlocks.push({ type: "image", source: imageSource(block.url), ...(cc ? { cache_control: cc } : {}) });
          break;
        }
        case "thinking":
          // Only replay Anthropic thinking signatures/redacted payloads to Anthropic to avoid cross-provider 400s.
          if (!isAnthropicThinkingBlock(block.provider)) break;
          if (block.redactedData !== undefined) {
            wireBlocks.push({ type: "redacted_thinking", data: block.redactedData });
          } else {
            wireBlocks.push({
              type: "thinking",
              thinking: block.text,
              ...(block.signature !== undefined ? { signature: block.signature } : {}),
            });
          }
          break;
        case "tool_use":
          wireBlocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.input });
          break;
        case "tool_result": {
          const cc = toCacheControl(block.cacheHint);
          wireBlocks.push({
            type: "tool_result",
            tool_use_id: block.toolUseId,
            content: block.content,
            is_error: !block.ok,
            ...(cc ? { cache_control: cc } : {}),
          });
          break;
        }
        case "opaque":
          if (block.provider === "anthropic" && block.payload && typeof block.payload === "object") {
            wireBlocks.push(block.payload as Record<string, unknown>);
          }
          break;
        case "blob_ref": {
          if (msg.role !== "user" || !block.mimeType.startsWith("image/")) throw new AIError("invalid_request", "Unsupported blob input");
          const cc = toCacheControl(block.cacheHint);
          wireBlocks.push({ type: "image", source: imageSource(block.uri), ...(cc ? { cache_control: cc } : {}) });
          break;
        }
      }
    }
    const msgCc = toCacheControl(msg.cacheHint);
    if (msgCc && wireBlocks.length > 0) {
      const last = wireBlocks[wireBlocks.length - 1] as Record<string, unknown>;
      if (last && !last.cache_control) {
        // A message-level hint must land on a block that accepts cache_control.
        // Anthropic accepts it on text, tool_result, tool_use and image blocks,
        // but rejects it on thinking blocks, and opaque payloads must pass
        // through untouched. Scan backwards so a message ending in tool_use
        // (the common rolling-tail case) still writes the breakpoint instead of
        // silently dropping it.
        for (let i = wireBlocks.length - 1; i >= 0; i--) {
          const block = wireBlocks[i] as Record<string, unknown>;
          if (!block) continue;
          if (
            block.type === "text" ||
            block.type === "tool_result" ||
            block.type === "tool_use" ||
            block.type === "image"
          ) {
            wireBlocks[i] = { ...block, cache_control: msgCc };
            break;
          }
        }
      }
    }
    return { role: msg.role, content: wireBlocks };
  });
}

function mapStopReason(reason: string | null | undefined, hasToolUse: boolean): ModelStopReason {
  if (reason === "tool_use" || (hasToolUse && !reason)) return "tool_use";
  if (reason === "max_tokens") return "max_tokens";
  return "end_turn";
}

function resolveMessagesUrl(baseUrl?: string): string {
  const clean = (baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  return clean.endsWith("/v1") ? `${clean}/messages` : `${clean}/v1/messages`;
}

type ActiveBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string; signature: string }
  | { kind: "redacted"; data: string }
  | { kind: "tool_use"; id: string; name: string; inputJson: string; seededInput?: Record<string, unknown> }
  | { kind: "opaque"; payload: Record<string, unknown>; inputJson: string };

function finalizeBlock(block: ActiveBlock): ContentBlock {
  switch (block.kind) {
    case "text":
      return { type: "text", text: block.text };
    case "redacted":
      return { type: "thinking", text: "", provider: "anthropic", redactedData: block.data };
    case "thinking":
      return {
        type: "thinking",
        text: block.text,
        provider: "anthropic",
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
    case "opaque":
      return { type: "opaque", provider: "anthropic", payload: { ...block.payload, ...(block.inputJson ? { input: safeJsonParseObject(block.inputJson) } : {}) } };
  }
}

export const anthropicAdapter: ModelAdapter = {
  async complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse> {
    if (req.reasoningEffort && !/^claude-(?:opus|sonnet|haiku)-4/i.test(profile.upstreamModel) && !/^claude-3-7-sonnet/i.test(profile.upstreamModel)) throw new AIError("invalid_request", "Reasoning effort is not supported for this Anthropic model; use /effort default");
    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const url = resolveMessagesUrl(profile.baseUrl);
    const body: Record<string, unknown> = {
      model: profile.upstreamModel,
      max_tokens: req.maxTokens ?? 4096,
      messages: buildAnthropicMessages(req),
      stream: true,
    };
    const anthropicSystem = buildAnthropicSystem(req.system);
    if (anthropicSystem !== undefined) body.system = anthropicSystem;
    if (req.temperature != null) {
      if (typeof req.providerOptions?.anthropicVersion === "string" && req.providerOptions.anthropicVersion >= "2026-10-21") {
        throw new AIError("invalid_request", "temperature is unsupported by this Anthropic API version");
      }
      body.temperature = req.temperature;
    }
    if (req.toolChoice != null || req.parallelToolCalls === false) {
      const choice = req.toolChoice ?? "auto";
      const type = typeof choice === "object" ? "tool" : choice === "required" ? "any" : choice;
      body.tool_choice = { type, ...(typeof choice === "object" ? { name: choice.name } : {}), ...(req.parallelToolCalls === false && type !== "none" ? { disable_parallel_tool_use: true } : {}) };
    }
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => {
        const cc = toCacheControl(t.cacheHint);
        return {
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
          ...(t.strict !== undefined ? { strict: t.strict } : {}),
          ...(cc ? { cache_control: cc } : {}),
        };
      });
    }
    if (req.providerOptions?.thinking && typeof req.providerOptions.thinking === "object") {
      body.thinking = req.providerOptions.thinking;
    }
    if (req.providerOptions?.outputConfig && typeof req.providerOptions.outputConfig === "object") {
      body.output_config = req.providerOptions.outputConfig;
    }
    if (req.reasoningEffort) {
      if (req.reasoningEffort === "xhigh") throw new AIError("invalid_request", "xhigh effort is not supported for Anthropic models; use low, medium, high, or default");
      if (/^claude-(?:opus|sonnet)-4[.-][6-9]/i.test(profile.upstreamModel)) {
        body.thinking = { type: "adaptive" };
        body.output_config = { ...(body.output_config as Record<string, unknown> | undefined), effort: req.reasoningEffort };
      } else {
        const budget = { low: 2048, medium: 8192, high: 16384 }[req.reasoningEffort];
        const maxTokens = req.maxTokens ?? budget + 4096;
        if (maxTokens <= budget) throw new AIError("invalid_request", "maxTokens must exceed the selected thinking budget");
        body.max_tokens = maxTokens;
        body.thinking = { type: "enabled", budget_tokens: budget };
      }
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": typeof req.providerOptions?.anthropicVersion === "string" ? req.providerOptions.anthropicVersion : "2023-06-01",
    };
    if (profile.apiKey) headers["x-api-key"] = profile.apiKey;

    const requestBody = JSON.stringify(limitCacheBreakpoints(opts?.transformBody ? opts.transformBody(body, req) : body));
    // Diagnostics are opt-in (the host enables them) and keyed by the session
    // affinity key; they only observe the request and never change it.
    const reportCache = opts?.sessionAffinityKey
      ? opts.promptCacheDiagnostics?.({ session: opts.sessionAffinityKey, url, body: requestBody, routingSessionId: null })
      : undefined;
    const resp = await fetchResponse(fetchFn, url, {
      method: "POST",
      headers: requestHeaders(headers, opts?.headers),
      body: requestBody,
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
        if (b.type === "text" && typeof b.text === "string") {
          blocks.push({ type: "text", text: b.text });
        } else if (b.type === "thinking" && typeof b.thinking === "string") {
          blocks.push({
            type: "thinking",
            text: b.thinking,
            provider: "anthropic",
            ...(typeof b.signature === "string" && b.signature ? { signature: b.signature } : {}),
          });
        } else if (b.type === "redacted_thinking" && typeof b.data === "string") {
          blocks.push({ type: "thinking", text: "", provider: "anthropic", redactedData: b.data });
        } else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
          blocks.push({
            type: "tool_use",
            id: b.id,
            name: b.name,
            input: (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>,
          });
        } else if (typeof b.type === "string") {
          blocks.push({ type: "opaque", provider: "anthropic", payload: b });
        }
      }
      const reportedInput = tokenCounter(json.usage?.input_tokens);
      const inputTokens = reportedInput ?? 0;
      const outputTokens = tokenCounter(json.usage?.output_tokens) ?? 0;
      const cacheReadTokens = reportedInput !== undefined ? tokenCounter(json.usage?.cache_read_input_tokens) : undefined;
      const cacheWriteTokens = reportedInput !== undefined ? tokenCounter(json.usage?.cache_creation_input_tokens) : undefined;
      const fallbackCost =
        opts?.estimateCost === false
          ? undefined
          : estimateCostMicrosUsd(
              profile,
              inputTokens,
              outputTokens,
              cacheReadTokens ?? 0,
              cacheWriteTokens ?? 0,
              resolveLegacyBuiltinModelSpec("anthropic", profile.upstreamModel).pricing,
            );
      const usage = {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(fallbackCost !== undefined ? { costMicrosUsd: fallbackCost } : {}),
      };
      reportCache?.(reportedInput === undefined ? undefined : usage);
      return {
        content: blocks,
        stopReason: mapStopReason(
          json.stop_reason,
          blocks.some((b) => b.type === "tool_use"),
        ),
        usage,
        model: profile.upstreamModel,
      };
    }

    const activeBlocks = new Map<number, ActiveBlock>();
    const finalizedBlocks = new Map<number, ContentBlock>();
    let finishReason: string | null = null;
    let streamDone = false;
    let inputTokens: number | undefined;
    let outputTokens = 0;
    let cacheReadTokens: number | undefined;
    let cacheWriteTokens: number | undefined;
    function updateUsage(usage?: Record<string, unknown>) {
      if (!usage) return;
      // Claude's delta counters are cumulative and can update the message_start values.
      inputTokens = tokenCounter(usage.input_tokens) ?? inputTokens;
      outputTokens = tokenCounter(usage.output_tokens) ?? outputTokens;
      cacheReadTokens = tokenCounter(usage.cache_read_input_tokens) ?? cacheReadTokens;
      cacheWriteTokens = tokenCounter(usage.cache_creation_input_tokens) ?? cacheWriteTokens;
    }

    for await (const ev of readSseEvents(resp.body)) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.type === "error") throw streamError(parsed.error);
      if (parsed.type === "message_stop") streamDone = true;
      if (parsed.type === "message_start") {
        updateUsage((parsed.message as { usage?: Record<string, unknown> } | undefined)?.usage);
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
        } else if (typeof cb.type === "string") {
          activeBlocks.set(idx, { kind: "opaque", payload: cb, inputJson: "" });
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
        } else if (delta.type === "input_json_delta" && active.kind === "opaque" && delta.partial_json != null) {
          active.inputJson += delta.partial_json;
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
        if (delta?.stop_reason) finishReason = delta.stop_reason;
        updateUsage(parsed.usage as Record<string, unknown> | undefined);
      }
    }

    if (!streamDone) throw new AIError("protocol_error", "Model stream ended before the response completed", true);
    for (const [idx, active] of activeBlocks.entries()) {
      finalizedBlocks.set(idx, finalizeBlock(active));
    }

    const blocks = [...finalizedBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => block);

    const streamFallbackCost =
      opts?.estimateCost === false
        ? undefined
        : estimateCostMicrosUsd(
            profile,
            inputTokens ?? 0,
            outputTokens,
            inputTokens !== undefined ? cacheReadTokens ?? 0 : 0,
            inputTokens !== undefined ? cacheWriteTokens ?? 0 : 0,
            resolveLegacyBuiltinModelSpec("anthropic", profile.upstreamModel).pricing,
          );

    const streamUsage = {
      inputTokens: inputTokens ?? 0,
      outputTokens,
      ...(inputTokens !== undefined && cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(inputTokens !== undefined && cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(streamFallbackCost !== undefined ? { costMicrosUsd: streamFallbackCost } : {}),
    };
    reportCache?.(inputTokens === undefined ? undefined : streamUsage);
    return {
      content: blocks,
      stopReason: mapStopReason(
        finishReason,
        blocks.some((b) => b.type === "tool_use"),
      ),
      usage: streamUsage,
      model: profile.upstreamModel,
    };
  },
};

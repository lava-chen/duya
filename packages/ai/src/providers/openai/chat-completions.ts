import { resolveLegacyBuiltinModelSpec } from "../../catalog/builtin.js";
import { AIError, fetchResponse, responseError, streamError } from "../../core/errors.js";
import { estimateCostMicrosUsd, type ModelProfileConfig } from "../../catalog/legacy.js";
import {
  flattenSystemPrompt,
  type ContentBlock,
  type ModelCompleteRequest,
  type ModelCompleteResponse,
  type ModelStopReason,
  type TokenUsage,
} from "../../core/schema.js";
import { readSseEvents } from "../../transport/sse.js";
import { splitInclusivePromptUsage, tokenCounter } from "../../usage/prompt-usage.js";
import {
  safeJsonParseObject,
  imageSource,
  requestHeaders,
  type ModelAdapter,
  type ModelAdapterOptions,
} from "../shared/adapter.js";

interface OpenAiToolCallPayload {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type OpenAiWireMessage =
  | { role: "system" | "developer"; content: string }
  | { role: "user"; content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> }
  | { role: "assistant"; content: string | null; reasoning_content?: string; tool_calls?: OpenAiToolCallPayload[] }
  | { role: "tool"; tool_call_id: string; content: string };

function buildOpenAiMessages(req: ModelCompleteRequest, developerRole = false, replayDeepSeekThinking = false): OpenAiWireMessage[] {
  const out: OpenAiWireMessage[] = [];
  const systemText = flattenSystemPrompt(req.system);
  if (systemText) {
    out.push({ role: developerRole ? "developer" : "system", content: systemText });
  }
  for (const msg of req.messages) {
    if (msg.role === "user") {
      const textParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          if (textParts.length > 0) {
            out.push({ role: "user", content: textParts.splice(0) });
            textParts.length = 0;
          }
          out.push({
            role: "tool",
            tool_call_id: block.toolUseId,
            content: block.content,
          });
        } else if (block.type === "text") {
          textParts.push({ type: "text", text: block.text });
        } else if (block.type === "image" || block.type === "blob_ref") {
          const url = block.type === "image" ? block.url : block.uri;
          if (block.type === "blob_ref" && !block.mimeType.startsWith("image/")) throw new AIError("invalid_request", "Unsupported blob input");
          imageSource(url);
          textParts.push({ type: "image_url", image_url: { url } });
        }
      }
      if (textParts.length > 0) {
        out.push({ role: "user", content: textParts });
      }
    } else {
      const textParts: string[] = [];
      const toolCalls: OpenAiToolCallPayload[] = [];
      const reasoningParts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "image" || block.type === "blob_ref") {
          throw new AIError("invalid_request", "Media input must be in a user message");
        } else if (block.type === "thinking" && replayDeepSeekThinking && block.provider === "deepseek") {
          reasoningParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }
      const wireMsg: OpenAiWireMessage = {
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("") : replayDeepSeekThinking && toolCalls.length > 0 ? "" : null,
      };
      if (toolCalls.length > 0) {
        wireMsg.tool_calls = toolCalls;
      }
      if (reasoningParts.length > 0 || (replayDeepSeekThinking && toolCalls.length > 0)) wireMsg.reasoning_content = reasoningParts.join("");
      out.push(wireMsg);
    }
  }
  return out;
}

function mapStopReason(reason: string | null | undefined, hasToolUse: boolean): ModelStopReason {
  if (reason === "tool_calls" || (hasToolUse && (!reason || reason === "stop"))) {
    return "tool_use";
  }
  if (reason === "length") return "max_tokens";
  return "end_turn";
}

interface OpenAiUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  cost?: number;
}

function buildOpenAiUsage(
  profile: ModelProfileConfig,
  usage: OpenAiUsagePayload | undefined,
  estimateCostFlag: boolean,
): TokenUsage {
  const details = usage?.prompt_tokens_details;
  const standardRead = tokenCounter(details?.cached_tokens);
  const nativeRead = tokenCounter(usage?.prompt_cache_hit_tokens);
  const nativeMiss = tokenCounter(usage?.prompt_cache_miss_tokens);
  const nativeTotal = nativeRead !== undefined && nativeMiss !== undefined
    ? tokenCounter(nativeRead + nativeMiss) : undefined;
  const total = tokenCounter(usage?.prompt_tokens) ?? nativeTotal;
  const conflictingReads = standardRead !== undefined && nativeRead !== undefined && standardRead !== nativeRead;
  const conflictingTotals = total !== undefined && nativeTotal !== undefined && total !== nativeTotal;
  const prompt = conflictingReads || conflictingTotals
    ? splitInclusivePromptUsage(total)
    : splitInclusivePromptUsage(total, details?.cached_tokens ?? usage?.prompt_cache_hit_tokens, details?.cache_write_tokens);
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = prompt;
  const outputTokens = tokenCounter(usage?.completion_tokens) ?? 0;
  const reasoningTokens = tokenCounter(usage?.completion_tokens_details?.reasoning_tokens);
  const upstreamCostUsd = usage?.cost;
  const upstreamCostMicros =
    typeof upstreamCostUsd === "number" && Number.isFinite(upstreamCostUsd) && upstreamCostUsd >= 0
      ? Math.round(upstreamCostUsd * 1_000_000)
      : undefined;

  let costMicrosUsd = upstreamCostMicros;
  let costSource: TokenUsage["costSource"] =
    upstreamCostMicros !== undefined ? "provider_discovered" : undefined;
  let costApproximate: boolean | undefined =
    upstreamCostMicros !== undefined ? false : undefined;

  if (costMicrosUsd === undefined && estimateCostFlag) {
    costMicrosUsd = estimateCostMicrosUsd(
      profile,
      inputTokens,
      outputTokens,
      cacheReadTokens ?? 0,
      cacheWriteTokens ?? 0,
      resolveLegacyBuiltinModelSpec("openai", profile.upstreamModel).pricing,
    );
  }

  return {
    ...prompt,
    outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costMicrosUsd !== undefined ? { costMicrosUsd } : {}),
    ...(costSource !== undefined ? { costSource } : {}),
    ...(costApproximate !== undefined ? { costApproximate } : {}),
  };
}

function resolveChatCompletionsUrl(baseUrl?: string): string {
  const clean = (baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  return /\/(?:v\d+(?:beta\d*)?|openai)$/i.test(clean) ? `${clean}/chat/completions` : `${clean}/v1/chat/completions`;
}

export const openAiAdapter: ModelAdapter = {
  async complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse> {
    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const url = resolveChatCompletionsUrl(profile.baseUrl);
    const nativeOpenAi = new URL(url).hostname === "api.openai.com";
    const deepSeek = profile.providerId === "deepseek" || new URL(url).hostname === "api.deepseek.com";
    const reasoningModel = /^(o\d|gpt-5|gpt-6)/i.test(profile.upstreamModel);
    const body: Record<string, unknown> = {
      model: profile.upstreamModel,
      messages: buildOpenAiMessages(req, nativeOpenAi && reasoningModel, deepSeek && Boolean(req.tools?.length)),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.maxTokens != null) body[nativeOpenAi ? "max_completion_tokens" : "max_tokens"] = req.maxTokens;
    if (req.temperature != null) body.temperature = req.temperature;
    if (deepSeek && req.providerOptions?.thinking && typeof req.providerOptions.thinking === "object") body.thinking = req.providerOptions.thinking;
    if (deepSeek && typeof req.providerOptions?.reasoningEffort === "string") body.reasoning_effort = req.providerOptions.reasoningEffort;
    if (req.reasoningEffort) {
      if (deepSeek) {
        if (!["high"].includes(req.reasoningEffort)) throw new AIError("invalid_request", "DeepSeek supports high effort in this interface; use /effort default for the model default");
        body.thinking = { type: "enabled" };
        body.reasoning_effort = req.reasoningEffort;
      } else if (nativeOpenAi && reasoningModel) {
        body.reasoning_effort = req.reasoningEffort;
      } else {
        throw new AIError("invalid_request", "Reasoning effort is not supported for this chat model or provider; use /effort default");
      }
    }
    if (req.toolChoice != null) body.tool_choice = typeof req.toolChoice === "string" ? req.toolChoice : { type: "function", function: { name: req.toolChoice.name } };
    if (req.parallelToolCalls != null) body.parallel_tool_calls = req.parallelToolCalls;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
          ...(t.strict !== undefined ? { strict: t.strict } : {}),
        },
      }));
    }

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;

    const requestBody = JSON.stringify(opts?.transformBody ? opts.transformBody(body, req) : body);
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
        choices?: Array<{
          finish_reason?: string | null;
          message?: {
            content?: string | null;
            refusal?: string | null;
            reasoning_content?: string | null;
            tool_calls?: OpenAiToolCallPayload[];
          };
        }>;
        usage?: OpenAiUsagePayload;
      };
      const choice = json.choices?.[0];
      const blocks: ContentBlock[] = [];
      if (choice?.message?.reasoning_content) {
        blocks.push({ type: "thinking", text: choice.message.reasoning_content, provider: deepSeek ? "deepseek" : "openai" });
      }
      if (choice?.message?.content) {
        blocks.push({ type: "text", text: choice.message.content });
      }
      if (choice?.message?.refusal) {
        blocks.push({ type: "text", text: choice.message.refusal });
      }
      const toolCalls = choice?.message?.tool_calls ?? [];
      for (const tc of toolCalls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: safeJsonParseObject(tc.function.arguments),
        });
      }
      const usage = buildOpenAiUsage(profile, json.usage, opts?.estimateCost !== false);
      reportCache?.(json.usage === undefined ? undefined : usage);
      return {
        content: blocks,
        stopReason: mapStopReason(choice?.finish_reason, toolCalls.length > 0),
        usage,
        model: profile.upstreamModel,
      };
    }

    let text = "";
    let thinking = "";
    let finishReason: string | null = null;
    let streamDone = false;
    let usageSnapshot: OpenAiUsagePayload | undefined;
    const toolCallsByIdx = new Map<
      number,
      { id: string; name: string; argsText: string }
    >();

    for await (const ev of readSseEvents(resp.body)) {
      if (ev.data === "[DONE]") { streamDone = true; break; }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.error) throw streamError(parsed.error);
      const usage = parsed.usage as OpenAiUsagePayload | undefined;
      if (usage) {
        // Usage chunks are snapshots, not deltas. A sparse chunk must not erase
        // fields received in earlier chunks; explicit zeros still take effect.
        usageSnapshot ??= {};
        for (const field of ["prompt_tokens", "completion_tokens", "prompt_cache_hit_tokens", "prompt_cache_miss_tokens", "cost"] as const) {
          if (usage[field] != null) usageSnapshot[field] = usage[field];
        }
        for (const field of ["prompt_tokens_details", "completion_tokens_details"] as const) {
          const details = usage[field];
          if (details && typeof details === "object") {
            const present = Object.fromEntries(Object.entries(details).filter(([, value]) => value != null));
            usageSnapshot[field] = { ...usageSnapshot[field], ...present };
          }
        }
      }

      const choices = parsed.choices as
        | Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
              refusal?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>
        | undefined;
      const choice = choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) continue;

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        thinking += delta.reasoning_content;
        opts?.onDelta?.({ type: "thinking_delta", text: delta.reasoning_content });
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        opts?.onDelta?.({ type: "text_delta", text: delta.content });
      }
      if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
        text += delta.refusal;
        opts?.onDelta?.({ type: "text_delta", text: delta.refusal });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const cur = toolCallsByIdx.get(idx) ?? {
            id: tc.id ?? `call_${idx}`,
            name: "",
            argsText: "",
          };
          if (tc.id) cur.id = tc.id;
          const nameDelta = tc.function?.name;
          if (nameDelta) cur.name += nameDelta;
          const argsDelta = tc.function?.arguments ?? "";
          if (argsDelta) cur.argsText += argsDelta;
          toolCallsByIdx.set(idx, cur);

          if (nameDelta || argsDelta) {
            opts?.onDelta?.({
              type: "tool_call_delta",
              toolCallId: cur.id,
              ...(nameDelta ? { name: cur.name } : {}),
              argsDelta,
            });
          }
        }
      }
    }

    if (!streamDone && !finishReason) throw new AIError("protocol_error", "Model stream ended before the response completed", true);
    const blocks: ContentBlock[] = [];
    if (thinking.length > 0) {
      blocks.push({ type: "thinking", text: thinking, provider: deepSeek ? "deepseek" : "openai" });
    }
    if (text.length > 0) {
      blocks.push({ type: "text", text });
    }
    const sortedCalls = [...toolCallsByIdx.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, tc] of sortedCalls) {
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: safeJsonParseObject(tc.argsText),
      });
    }

    const usage = buildOpenAiUsage(profile, usageSnapshot, opts?.estimateCost !== false);
    reportCache?.(usageSnapshot === undefined ? undefined : usage);
    return {
      content: blocks,
      stopReason: mapStopReason(finishReason, sortedCalls.length > 0),
      usage,
      model: profile.upstreamModel,
    };
  },
};

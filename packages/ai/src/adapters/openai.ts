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

interface OpenAiToolCallPayload {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type OpenAiWireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCallPayload[] }
  | { role: "tool"; tool_call_id: string; content: string };

function buildOpenAiMessages(req: ModelCompleteRequest): OpenAiWireMessage[] {
  const out: OpenAiWireMessage[] = [];
  if (req.system) {
    out.push({ role: "system", content: req.system });
  }
  for (const msg of req.messages) {
    if (msg.role === "user") {
      const textParts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          if (textParts.length > 0) {
            out.push({ role: "user", content: textParts.join("\n") });
            textParts.length = 0;
          }
          out.push({
            role: "tool",
            tool_call_id: block.toolUseId,
            content: block.content,
          });
        } else if (block.type === "text") {
          textParts.push(block.text);
        }
      }
      if (textParts.length > 0) {
        out.push({ role: "user", content: textParts.join("\n") });
      }
    } else {
      const textParts: string[] = [];
      const toolCalls: OpenAiToolCallPayload[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          textParts.push(block.text);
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
        content: textParts.length > 0 ? textParts.join("") : null,
      };
      if (toolCalls.length > 0) {
        wireMsg.tool_calls = toolCalls;
      }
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
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  cost?: number;
}

function buildOpenAiUsage(
  profile: ModelProfileConfig,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number | undefined,
  reasoningTokens: number | undefined,
  upstreamCostUsd: number | undefined,
  estimateCostFlag: boolean,
): TokenUsage {
  const upstreamCostMicros =
    typeof upstreamCostUsd === "number" && Number.isFinite(upstreamCostUsd) && upstreamCostUsd >= 0
      ? Math.round(upstreamCostUsd * 1_000_000)
      : undefined;

  let costMicrosUsd = upstreamCostMicros;
  const costSource: TokenUsage["costSource"] =
    upstreamCostMicros !== undefined ? "provider_discovered" : undefined;
  const costApproximate: boolean | undefined =
    upstreamCostMicros !== undefined ? false : undefined;

  if (costMicrosUsd === undefined && estimateCostFlag) {
    costMicrosUsd = estimateCostMicrosUsd(
      profile,
      inputTokens,
      outputTokens,
      cacheReadTokens ?? 0,
      0,
      resolveLegacyBuiltinModelSpec("openai", profile.upstreamModel).pricing,
    );
  }

  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costMicrosUsd !== undefined ? { costMicrosUsd } : {}),
    ...(costSource !== undefined ? { costSource } : {}),
    ...(costApproximate !== undefined ? { costApproximate } : {}),
  };
}

function resolveChatCompletionsUrl(baseUrl?: string): string {
  const clean = (baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
  return clean.endsWith("/v1") ? `${clean}/chat/completions` : `${clean}/v1/chat/completions`;
}

export const openAiAdapter: ModelAdapter = {
  async complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse> {
    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const url = resolveChatCompletionsUrl(profile.baseUrl);
    const body: Record<string, unknown> = {
      model: profile.upstreamModel,
      messages: buildOpenAiMessages(req),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.maxTokens != null) body.max_tokens = req.maxTokens;
    if (req.temperature != null) body.temperature = req.temperature;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    }

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;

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
        choices?: Array<{
          finish_reason?: string | null;
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: OpenAiToolCallPayload[];
          };
        }>;
        usage?: OpenAiUsagePayload;
      };
      const choice = json.choices?.[0];
      const blocks: ContentBlock[] = [];
      if (choice?.message?.reasoning_content) {
        blocks.push({ type: "thinking", text: choice.message.reasoning_content });
      }
      if (choice?.message?.content) {
        blocks.push({ type: "text", text: choice.message.content });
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
      const inputTokens = Number(json.usage?.prompt_tokens ?? 0);
      const outputTokens = Number(json.usage?.completion_tokens ?? 0);
      return {
        content: blocks,
        stopReason: mapStopReason(choice?.finish_reason, toolCalls.length > 0),
        usage: buildOpenAiUsage(
          profile,
          inputTokens,
          outputTokens,
          json.usage?.prompt_tokens_details?.cached_tokens,
          json.usage?.completion_tokens_details?.reasoning_tokens,
          json.usage?.cost,
          opts?.estimateCost !== false,
        ),
        model: profile.upstreamModel,
      };
    }

    let text = "";
    let thinking = "";
    let finishReason: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens: number | undefined;
    let reasoningTokens: number | undefined;
    let upstreamCostUsd: number | undefined;
    const toolCallsByIdx = new Map<
      number,
      { id: string; name: string; argsText: string }
    >();

    for await (const ev of readSseEvents(resp.body)) {
      if (ev.data === "[DONE]") break;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.error) throw streamError(parsed.error);
      const usage = parsed.usage as OpenAiUsagePayload | undefined;
      if (usage) {
        if (usage.prompt_tokens != null) inputTokens = Number(usage.prompt_tokens);
        if (usage.completion_tokens != null) outputTokens = Number(usage.completion_tokens);
        if (usage.prompt_tokens_details?.cached_tokens != null) {
          cacheReadTokens = Number(usage.prompt_tokens_details.cached_tokens);
        }
        if (usage.completion_tokens_details?.reasoning_tokens != null) {
          reasoningTokens = Number(usage.completion_tokens_details.reasoning_tokens);
        }
        if (typeof usage.cost === "number") {
          upstreamCostUsd = usage.cost;
        }
      }

      const choices = parsed.choices as
        | Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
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

    const blocks: ContentBlock[] = [];
    if (thinking.length > 0) {
      blocks.push({ type: "thinking", text: thinking });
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

    return {
      content: blocks,
      stopReason: mapStopReason(finishReason, sortedCalls.length > 0),
      usage: buildOpenAiUsage(
        profile,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        reasoningTokens,
        upstreamCostUsd,
        opts?.estimateCost !== false,
      ),
      model: profile.upstreamModel,
    };
  },
};

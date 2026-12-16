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
  requestHeaders,
  safeJsonParseObject,
  imageSource,
  type ModelAdapter,
  type ModelAdapterOptions,
} from "../shared/adapter.js";

function normalizeIdPart(part: string): string {
  const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+$/, "");
  return sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
}

function splitToolUseId(toolUseId: string): { callId: string; itemId?: string } {
  const sep = toolUseId.indexOf("|");
  if (sep < 0) return { callId: normalizeIdPart(toolUseId) || "call_0" };
  const callId = normalizeIdPart(toolUseId.slice(0, sep)) || "call_0";
  const itemId = normalizeIdPart(toolUseId.slice(sep + 1));
  return itemId ? { callId, itemId } : { callId };
}

function buildToolUseId(callId: string | undefined, itemId: string | undefined, fallbackIndex: number): string {
  const cleanCallId = callId && callId.length > 0 ? callId : `call_${fallbackIndex}`;
  return itemId && itemId.length > 0 && itemId !== cleanCallId
    ? `${cleanCallId}|${itemId}`
    : cleanCallId;
}

function isCodexBackendUrl(baseUrl?: string): boolean {
  const clean = (baseUrl ?? "").replace(/\/+$/, "").toLowerCase();
  return (
    clean.includes("/backend-api") ||
    clean.endsWith("/codex") ||
    clean.endsWith("/codex/responses")
  );
}

function isOfficialCodexEndpoint(url: string): boolean {
  let target: URL;
  try { target = new URL(url); } catch { return false; }
  return target.origin === "https://chatgpt.com" &&
    !target.username && !target.password && !target.search && !target.hash &&
    target.pathname === "/backend-api/codex/responses";
}

export function resolveResponsesUrl(baseUrl?: string): string {
  const clean = (baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  if (clean.endsWith("/codex/responses") || clean.endsWith("/responses")) {
    return clean;
  }
  if (clean.endsWith("/codex")) {
    return `${clean}/responses`;
  }
  if (clean.includes("/backend-api")) {
    return `${clean}/codex/responses`;
  }
  if (clean.endsWith("/v1") || /\/v\d+(?:alpha|beta)?$/i.test(clean) || clean.includes("/v1/")) {
    return `${clean}/responses`;
  }
  return `${clean}/v1/responses`;
}

function buildResponsesInput(req: ModelCompleteRequest): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  const systemText = flattenSystemPrompt(req.system);
  if (systemText.length > 0) {
    // Keep system prompt as a leading developer item for Codex & reasoning models.
    input.push({ role: "developer", content: systemText });
  }

  let msgIndex = 0;
  for (const msg of req.messages) {
    if (msg.role === "user") {
      const textParts: Array<Record<string, unknown>> = [];
      const flushUserText = () => {
        if (textParts.length === 0) return;
        input.push({
          role: "user",
          content: textParts.slice(),
        });
        textParts.length = 0;
      };
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          flushUserText();
          const { callId } = splitToolUseId(block.toolUseId);
          input.push({
            type: "function_call_output",
            call_id: callId,
            output: block.content.length > 0 ? block.content : "(no tool output)",
          });
        } else if (block.type === "text" && block.text.length > 0) {
          textParts.push({ type: "input_text", text: block.text });
        } else if (block.type === "image" || block.type === "blob_ref") {
          const url = block.type === "image" ? block.url : block.uri;
          if (block.type === "blob_ref" && !block.mimeType.startsWith("image/")) throw new AIError("invalid_request", "Unsupported blob input");
          imageSource(url);
          textParts.push({ type: "input_image", image_url: url });
        }
      }
      flushUserText();
    } else {
      let textIndex = 0;
      for (const block of msg.content) {
        if (block.type === "image" || block.type === "blob_ref") {
          throw new AIError("invalid_request", "Media input must be in a user message");
        } else if (block.type === "thinking") {
          if (block.provider && block.provider !== "openai" && block.provider !== "openai-responses") {
            continue;
          }
          const signatureObj = block.signature ? safeJsonParseObject(block.signature) : null;
          if (signatureObj && signatureObj.type === "reasoning") {
            input.push(signatureObj);
          }
        } else if (block.type === "opaque") {
          if (
            (block.provider === "openai" || block.provider === "openai-responses") &&
            block.payload &&
            typeof block.payload === "object"
          ) {
            input.push(block.payload as Record<string, unknown>);
          }
        } else if (block.type === "text" && block.text.length > 0) {
          input.push({
            type: "message",
            role: "assistant",
            ...(block.phase ? { phase: block.phase } : {}),
            id: `msg_${msgIndex}_${textIndex++}`,
            status: "completed",
            content: [{ type: "output_text", text: block.text, annotations: [] }],
          });
        } else if (block.type === "tool_use") {
          const { callId, itemId } = splitToolUseId(block.id);
          input.push({
            type: "function_call",
            ...(itemId && itemId.startsWith("fc_") ? { id: itemId } : {}),
            call_id: callId,
            name: block.name,
            arguments: JSON.stringify(block.input),
            status: "completed",
          });
        }
      }
    }
    msgIndex++;
  }

  return input;
}

interface ResponsesUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
  };
}

function buildResponsesUsage(
  profile: ModelProfileConfig,
  usage: ResponsesUsagePayload | undefined,
  estimateCostFlag: boolean,
): TokenUsage {
  const prompt = splitInclusivePromptUsage(
    usage?.input_tokens, usage?.input_tokens_details?.cached_tokens, usage?.input_tokens_details?.cache_write_tokens,
  );
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = prompt;
  const outputTokens = tokenCounter(usage?.output_tokens) ?? 0;
  const reasoningTokens = tokenCounter(usage?.output_tokens_details?.reasoning_tokens);

  const costMicrosUsd = estimateCostFlag
    ? estimateCostMicrosUsd(
        profile,
        inputTokens,
        outputTokens,
        cacheReadTokens ?? 0,
        cacheWriteTokens ?? 0,
        resolveLegacyBuiltinModelSpec("openai", profile.upstreamModel).pricing,
      )
    : undefined;

  return {
    ...prompt,
    outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costMicrosUsd !== undefined ? { costMicrosUsd } : {}),
  };
}

function mapStopReason(
  status: string | undefined,
  incompleteReason: unknown,
  hasToolUse: boolean,
): ModelStopReason {
  if (status === "incomplete") {
    if (incompleteReason === "max_output_tokens") return "max_tokens";
    // A content filter or unclassified incomplete response is not safe to
    // interpret as a completed function call, nor as a length retry hint.
    throw new AIError("protocol_error", "Model response was incomplete for a reason other than the output token limit");
  }
  if (status === "failed" || status === "cancelled" || status === "in_progress" || status === "queued") {
    throw new AIError("protocol_error", "Model response did not reach a completed state");
  }
  if (hasToolUse) return "tool_use";
  return "end_turn";
}

type StreamSlot =
  | { kind: "thinking"; text: string; signature?: string; itemId?: string }
  | { kind: "text"; text: string; phase?: "commentary" | "final_answer" }
  | { kind: "opaque"; payload: Record<string, unknown> }
  | { kind: "tool_use"; id: string; name: string; argsText: string; announcedName: boolean };

function extractItemText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const obj = part as Record<string, unknown>;
    if (typeof obj.text === "string") out += obj.text;
    else if (typeof obj.refusal === "string") out += obj.refusal;
  }
  return out;
}

function extractReasoningText(item: Record<string, unknown>): string {
  const summary = Array.isArray(item.summary)
    ? item.summary
        .map((s) => (s && typeof s === "object" && typeof (s as Record<string, unknown>).text === "string"
          ? (s as { text: string }).text
          : ""))
        .filter((s) => s.length > 0)
        .join("\n\n")
    : "";
  if (summary) return summary;
  const content = Array.isArray(item.content)
    ? item.content
        .map((c) => (c && typeof c === "object" && typeof (c as Record<string, unknown>).text === "string"
          ? (c as { text: string }).text
          : ""))
        .filter((s) => s.length > 0)
        .join("\n\n")
    : "";
  return content;
}

function finalizeSlots(slots: Iterable<StreamSlot>): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const slot of slots) {
    if (slot.kind === "thinking") {
      if (slot.text.length > 0 || slot.signature) {
        blocks.push({
          type: "thinking",
          text: slot.text,
          provider: "openai-responses",
          ...(slot.signature ? { signature: slot.signature } : {}),
        });
      }
    } else if (slot.kind === "text") {
      if (slot.text.length > 0) {
        blocks.push({ type: "text", text: slot.text, ...(slot.phase ? { phase: slot.phase } : {}) });
      }
    } else if (slot.kind === "opaque") {
      blocks.push({ type: "opaque", provider: "openai-responses", payload: slot.payload });
    } else {
      blocks.push({
        type: "tool_use",
        id: slot.id,
        name: slot.name,
        input: safeJsonParseObject(slot.argsText) ?? {},
      });
    }
  }
  return blocks;
}

function blocksFromJsonResponse(outputItems: unknown): ContentBlock[] {
  if (!Array.isArray(outputItems)) return [];
  const slots: StreamSlot[] = [];
  let idx = 0;
  for (const raw of outputItems) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.type === "reasoning") {
      slots.push({
        kind: "thinking",
        text: extractReasoningText(item),
        signature: JSON.stringify(item),
        ...(typeof item.id === "string" ? { itemId: item.id } : {}),
      });
    } else if (item.type === "message") {
      slots.push({ kind: "text", text: extractItemText(item.content), ...(item.phase === "commentary" || item.phase === "final_answer" ? { phase: item.phase } : {}) });
    } else if (item.type === "function_call") {
      slots.push({
        kind: "tool_use",
        id: buildToolUseId(
          typeof item.call_id === "string" ? item.call_id : undefined,
          typeof item.id === "string" ? item.id : undefined,
          idx,
        ),
        name: typeof item.name === "string" ? item.name : "",
        argsText: typeof item.arguments === "string" ? item.arguments : "{}",
        announcedName: true,
      });
    } else if (typeof item.type === "string") {
      slots.push({ kind: "opaque", payload: item });
    }
    idx++;
  }
  return finalizeSlots(slots);
}

export const openAiResponsesAdapter: ModelAdapter = {
  async complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse> {
    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const url = resolveResponsesUrl(profile.baseUrl);
    const codexBackend = isCodexBackendUrl(profile.baseUrl);
    const codexAffinity = profile.providerId === "openai-codex" && isOfficialCodexEndpoint(url);
    const explicitCacheKey = req.providerOptions?.promptCacheKey;
    const cacheKey = typeof explicitCacheKey === "string" && explicitCacheKey.length > 0
      ? explicitCacheKey : opts?.sessionAffinityKey;

    const body: Record<string, unknown> = {
      model: profile.upstreamModel,
      input: buildResponsesInput(req),
      store: req.providerOptions?.store === true,
      stream: true,
      tool_choice: typeof req.toolChoice === "object" ? { type: "function", name: req.toolChoice.name } : (req.toolChoice ?? "auto"),
      parallel_tool_calls: req.parallelToolCalls ?? true,
      include: ["reasoning.encrypted_content"],
    };
    if (codexBackend) {
      body.text = { verbosity: "low" };
    }
    if (codexAffinity && cacheKey) body.prompt_cache_key = cacheKey;
    if (req.maxTokens != null) {
      body.max_output_tokens = codexBackend ? Math.max(req.maxTokens, 16) : req.maxTokens;
    }
    if (req.temperature != null) {
      body.temperature = req.temperature;
    }
    if (typeof req.providerOptions?.previousResponseId === "string" && req.providerOptions.previousResponseId) {
      body.previous_response_id = req.providerOptions.previousResponseId;
    }
    if (req.providerOptions?.reasoning && typeof req.providerOptions.reasoning === "object") {
      body.reasoning = req.providerOptions.reasoning;
    }
    if (req.reasoningEffort) {
      if (!/^(o\d|gpt-5|gpt-6)/i.test(profile.upstreamModel)) throw new AIError("invalid_request", "Reasoning effort is not supported for this Responses model; use /effort default");
      body.reasoning = { ...(body.reasoning as Record<string, unknown> | undefined), effort: req.reasoningEffort };
    }
    const nativeTools = req.providerOptions?.responsesTools;
    if (nativeTools !== undefined && (!Array.isArray(nativeTools) || nativeTools.some((tool) => !tool || typeof tool !== "object" || Array.isArray(tool) || typeof tool.type !== "string"))) {
      throw new AIError("invalid_request", "responsesTools must be an array of tool objects with a type");
    }
    const tools = (req.tools ?? []).map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        strict: t.strict ?? false,
      }));
    if (tools.length || (Array.isArray(nativeTools) && nativeTools.length)) body.tools = [...tools, ...(Array.isArray(nativeTools) ? nativeTools : [])];

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      ...(codexBackend ? { "openai-beta": "responses=experimental" } : {}),
      // The cache lookup key and the routing-affinity header use the same identity by default.
      ...(codexAffinity && cacheKey ? { "session-id": cacheKey } : {}),
    };
    if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;

    const requestBody = JSON.stringify(opts?.transformBody ? opts.transformBody(body, req) : body);
    const finalHeaders = requestHeaders(headers, opts?.headers);
    const reportCache = opts?.sessionAffinityKey
      ? opts.promptCacheDiagnostics?.({
        session: opts.sessionAffinityKey, url, body: requestBody, routingSessionId: finalHeaders.get("session-id"),
      })
      : undefined;
    const resp = await fetchResponse(fetchFn, url, {
      method: "POST",
      headers: finalHeaders,
      body: requestBody,
      signal: opts?.signal,
    });

    if (!resp.ok) {
      throw await responseError(resp);
    }

    const contentType = resp.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
      const json = (await resp.json()) as {
        id?: string;
        status?: string;
        incomplete_details?: { reason?: unknown } | null;
        error?: unknown;
        output?: unknown[];
        usage?: ResponsesUsagePayload;
      };
      if (json.status === "failed" || json.error) {
        throw streamError(json.error ?? { type: "server_error" });
      }
      const content = blocksFromJsonResponse(json.output);
      const hasToolUse = content.some((b) => b.type === "tool_use");
      const usage = buildResponsesUsage(profile, json.usage, opts?.estimateCost !== false);
      reportCache?.(json.usage?.input_tokens === undefined ? undefined : usage);
      return {
        content,
        stopReason: mapStopReason(json.status, json.incomplete_details?.reason, hasToolUse),
        usage,
        model: profile.upstreamModel,
        ...(json.id ? { responseId: json.id } : {}),
      };
    }

    if (!resp.body) {
      throw new AIError("protocol_error", "Empty response body from upstream");
    }

    const orderedKeys: number[] = [];
    const slotsByOutputIndex = new Map<number, StreamSlot>();
    let terminalStatus: string | undefined;
    let incompleteReason: unknown;
    let usagePayload: ResponsesUsagePayload | undefined;
    let responseId: string | undefined;

    const getOrCreateSlot = (outputIndex: number, item: Record<string, unknown>): StreamSlot | undefined => {
      const existing = slotsByOutputIndex.get(outputIndex);
      if (existing) return existing;

      let created: StreamSlot | undefined;
      if (item.type === "reasoning") {
        created = {
          kind: "thinking",
          text: "",
          ...(typeof item.id === "string" ? { itemId: item.id } : {}),
        };
      } else if (item.type === "message") {
        created = { kind: "text", text: "", ...(item.phase === "commentary" || item.phase === "final_answer" ? { phase: item.phase } : {}) };
      } else if (item.type === "function_call") {
        const name = typeof item.name === "string" ? item.name : "";
        const argsText = typeof item.arguments === "string" ? item.arguments : "";
        const id = buildToolUseId(
          typeof item.call_id === "string" ? item.call_id : undefined,
          typeof item.id === "string" ? item.id : undefined,
          outputIndex,
        );
        created = {
          kind: "tool_use",
          id,
          name,
          argsText,
          announcedName: name.length > 0,
        };
        if (name.length > 0) {
          opts?.onDelta?.({
            type: "tool_call_delta",
            toolCallId: id,
            name,
            argsDelta: argsText,
          });
        }
      } else if (typeof item.type === "string") {
        created = { kind: "opaque", payload: item };
      }
      if (created) {
        orderedKeys.push(outputIndex);
        slotsByOutputIndex.set(outputIndex, created);
      }
      return created;
    };

    for await (const ev of readSseEvents(resp.body)) {
      if (ev.data === "[DONE]") break;
      const parsed = safeJsonParseObject(ev.data);
      if (!parsed) continue;
      const type = typeof parsed.type === "string" ? parsed.type : ev.event;

      if (type === "error") {
        throw streamError(parsed.error ?? { code: parsed.code, message: parsed.message });
      }
      if (type === "response.failed") {
        const response = parsed.response as { error?: unknown } | undefined;
        throw streamError(response?.error ?? parsed.error ?? parsed);
      }

      if (type === "response.output_item.added") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : orderedKeys.length;
        const item = parsed.item;
        if (item && typeof item === "object") {
          getOrCreateSlot(idx, item as Record<string, unknown>);
        }
        continue;
      }

      if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : -1;
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        const slot = slotsByOutputIndex.get(idx);
        if (slot?.kind === "thinking" && delta.length > 0) {
          slot.text += delta;
          opts?.onDelta?.({ type: "thinking_delta", text: delta });
        }
        continue;
      }

      if (type === "response.reasoning_summary_part.done") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : -1;
        const slot = slotsByOutputIndex.get(idx);
        if (slot?.kind === "thinking" && slot.text.length > 0 && !slot.text.endsWith("\n\n")) {
          slot.text += "\n\n";
          opts?.onDelta?.({ type: "thinking_delta", text: "\n\n" });
        }
        continue;
      }

      if (type === "response.output_text.delta" || type === "response.refusal.delta") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : -1;
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        const slot = slotsByOutputIndex.get(idx);
        if (slot?.kind === "text" && delta.length > 0) {
          slot.text += delta;
          opts?.onDelta?.({ type: "text_delta", text: delta });
        }
        continue;
      }

      if (type === "response.function_call_arguments.delta") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : -1;
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        const slot = slotsByOutputIndex.get(idx);
        if (slot?.kind === "tool_use" && delta.length > 0) {
          slot.argsText += delta;
          opts?.onDelta?.({
            type: "tool_call_delta",
            toolCallId: slot.id,
            ...(slot.announcedName ? {} : { name: slot.name }),
            argsDelta: delta,
          });
          slot.announcedName = true;
        }
        continue;
      }

      if (type === "response.function_call_arguments.done") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : -1;
        const fullArgs = typeof parsed.arguments === "string" ? parsed.arguments : undefined;
        const slot = slotsByOutputIndex.get(idx);
        if (slot?.kind === "tool_use" && fullArgs !== undefined) {
          if (fullArgs.startsWith(slot.argsText) && fullArgs.length > slot.argsText.length) {
            const remainder = fullArgs.slice(slot.argsText.length);
            opts?.onDelta?.({
              type: "tool_call_delta",
              toolCallId: slot.id,
              ...(slot.announcedName ? {} : { name: slot.name }),
              argsDelta: remainder,
            });
            slot.announcedName = true;
          }
          slot.argsText = fullArgs;
        }
        continue;
      }

      if (type === "response.output_item.done") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : orderedKeys.length;
        const rawItem = parsed.item;
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem as Record<string, unknown>;
        const slot = getOrCreateSlot(idx, item);
        if (!slot) continue;

        if (slot.kind === "opaque") {
          slot.payload = item;
        } else if (item.type === "reasoning" && slot.kind === "thinking") {
          const itemText = extractReasoningText(item);
          if (itemText && slot.text.length === 0) {
            slot.text = itemText;
            opts?.onDelta?.({ type: "thinking_delta", text: itemText });
          } else if (itemText) {
            slot.text = itemText;
          }
          slot.signature = JSON.stringify(item);
        } else if (item.type === "message" && slot.kind === "text") {
          if (item.phase === "commentary" || item.phase === "final_answer") slot.phase = item.phase;
          const itemText = extractItemText(item.content);
          if (itemText && slot.text.length === 0) {
            slot.text = itemText;
            opts?.onDelta?.({ type: "text_delta", text: itemText });
          } else if (itemText) {
            slot.text = itemText;
          }
        } else if (item.type === "function_call" && slot.kind === "tool_use") {
          if (typeof item.name === "string" && item.name.length > 0) {
            slot.name = item.name;
          }
          slot.id = buildToolUseId(
            typeof item.call_id === "string" ? item.call_id : undefined,
            typeof item.id === "string" ? item.id : undefined,
            idx,
          );
          if (typeof item.arguments === "string" && item.arguments.length > 0) {
            if (slot.argsText.length === 0) {
              opts?.onDelta?.({
                type: "tool_call_delta",
                toolCallId: slot.id,
                name: slot.name,
                argsDelta: item.arguments,
              });
              slot.announcedName = true;
            }
            slot.argsText = item.arguments;
          }
        }
        continue;
      }

      if (type === "response.completed" || type === "response.incomplete") {
        const response = parsed.response as
          | {
              id?: string;
              status?: string;
              incomplete_details?: { reason?: unknown } | null;
              usage?: ResponsesUsagePayload;
              output?: unknown[];
            }
          | undefined;
        if (response) {
          responseId = response.id;
          terminalStatus = type === "response.incomplete" ? "incomplete" : response.status ?? "completed";
          incompleteReason = response.incomplete_details?.reason;
          if (response.usage) usagePayload = response.usage;

          // Backfill encrypted reasoning signatures if omitted from output_item.done.
          if (Array.isArray(response.output)) {
            for (const rawOut of response.output) {
              if (!rawOut || typeof rawOut !== "object") continue;
              const outObj = rawOut as Record<string, unknown>;
              if (outObj.type === "reasoning" && typeof outObj.id === "string") {
                for (const slot of slotsByOutputIndex.values()) {
                  if (slot.kind === "thinking" && slot.itemId === outObj.id) {
                    slot.signature = JSON.stringify(outObj);
                  }
                }
              }
            }
          }
          // The response is terminal even if a relay leaves HTTP open.
          // Exiting the SSE iterator releases/cancels the body.
          break;
        }
      }
    }

    if (!terminalStatus) throw new AIError("protocol_error", "Model stream ended before the response completed", true);
    const orderedSlots: StreamSlot[] = [];
    for (const key of orderedKeys) {
      const slot = slotsByOutputIndex.get(key);
      if (slot) orderedSlots.push(slot);
    }
    const content = finalizeSlots(orderedSlots);
    const hasToolUse = content.some((b) => b.type === "tool_use");

    const usage = buildResponsesUsage(profile, usagePayload, opts?.estimateCost !== false);
    reportCache?.(usagePayload?.input_tokens === undefined ? undefined : usage);
    return {
      content,
      stopReason: mapStopReason(terminalStatus, incompleteReason, hasToolUse),
      usage,
      model: profile.upstreamModel,
      ...(responseId ? { responseId } : {}),
    };
  },
};

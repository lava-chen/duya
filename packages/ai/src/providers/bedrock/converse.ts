import { AIError, fetchResponse, responseError } from "../../core/errors.js";
import { type ContentBlock, type ModelCompleteRequest, type ModelCompleteResponse } from "../../core/schema.js";
import type { ModelProfileConfig } from "../../catalog/legacy.js";
import { imageSource, requestHeaders, safeJsonParseObject, type ModelAdapter, type ModelAdapterOptions } from "../shared/adapter.js";
import { readAwsEvents } from "../../transport/aws-eventstream.js";

type Obj = Record<string, unknown>;
function obj(value: unknown): value is Obj { return !!value && typeof value === "object" && !Array.isArray(value); }
function appendBase64(left: string, right: string): string {
  try { return btoa(atob(left) + atob(right)); }
  catch { throw new AIError("protocol_error", "Invalid Bedrock redacted reasoning"); }
}
function content(block: ContentBlock): Obj | undefined {
  if (block.type === "text") return { text: block.text };
  if (block.type === "tool_use") return { toolUse: { toolUseId: block.id, name: block.name, input: block.input } };
  if (block.type === "tool_result") return { toolResult: { toolUseId: block.toolUseId, content: [{ text: block.content }], status: block.ok ? "success" : "error" } };
  if (block.type === "thinking" && block.provider === "bedrock-converse") {
    return { reasoningContent: block.redactedData !== undefined ? { redactedContent: block.redactedData } : { reasoningText: { text: block.text, signature: block.signature } } };
  }
  if (block.type === "image" || block.type === "blob_ref") {
    const source = imageSource(block.type === "image" ? block.url : block.uri);
    if (source.type !== "base64") throw new AIError("invalid_request", "Bedrock image input requires base64 data");
    const format = source.media_type.slice(6);
    return { image: { format, source: { bytes: source.data } } };
  }
  if (block.type === "opaque" && block.provider === "bedrock-converse" && obj(block.payload)) return block.payload;
  return undefined;
}
function buildBody(req: ModelCompleteRequest): Obj {
  const messages = req.messages.map((message) => {
    const parts: Obj[] = [];
    for (const block of message.content) {
      const part = content(block);
      if (part) parts.push(part);
      if (part && "cacheHint" in block && block.cacheHint) parts.push({ cachePoint: { type: "default" } });
    }
    if (!parts.length) throw new AIError("invalid_request", "Bedrock message has no supported content");
    if (message.cacheHint) parts.push({ cachePoint: { type: "default" } });
    return { role: message.role, content: parts };
  });
  const system: Obj[] = [];
  if (typeof req.system === "string" && req.system) system.push({ text: req.system });
  else if (Array.isArray(req.system)) for (const part of req.system) {
    if (part.text) system.push({ text: part.text });
    if (part.text && part.cacheHint) system.push({ cachePoint: { type: "default" } });
  }
  const inferenceConfig: Obj = {};
  if (req.maxTokens !== undefined) inferenceConfig.maxTokens = req.maxTokens;
  if (req.temperature !== undefined) inferenceConfig.temperature = req.temperature;
  const body: Obj = { messages, ...(system.length ? { system } : {}), ...(Object.keys(inferenceConfig).length ? { inferenceConfig } : {}) };
  if (req.parallelToolCalls === false) throw new AIError("invalid_request", "Bedrock Converse does not support disabling parallel tool calls");
  if (req.tools?.length && req.toolChoice !== "none") {
    const tools: Obj[] = [];
    for (const tool of req.tools) {
      tools.push({ toolSpec: { name: tool.name, description: tool.description, inputSchema: { json: tool.inputSchema }, ...(tool.strict !== undefined ? { strict: tool.strict } : {}) } });
      if (tool.cacheHint) tools.push({ cachePoint: { type: "default" } });
    }
    const choice = req.toolChoice;
    body.toolConfig = { tools, ...(choice ? { toolChoice: typeof choice === "object" ? { tool: { name: choice.name } } : choice === "required" ? { any: {} } : { auto: {} } } : {}) };
  }
  if (obj(req.providerOptions?.bedrockAdditionalModelRequestFields)) body.additionalModelRequestFields = req.providerOptions.bedrockAdditionalModelRequestFields;
  return body;
}

type Slot = { kind: "text"; text: string } | { kind: "thinking"; text: string; signature: string; redacted: string } | { kind: "tool"; id: string; name: string; input: string };
export const bedrockConverseAdapter: ModelAdapter = {
  async complete(profile: ModelProfileConfig, req: ModelCompleteRequest, opts?: ModelAdapterOptions): Promise<ModelCompleteResponse> {
    if (req.reasoningEffort) throw new AIError("invalid_request", "Reasoning effort is not yet supported for Bedrock models; use /effort default");
    const body = buildBody(req);
    const base = (profile.baseUrl || "https://bedrock-runtime.us-east-1.amazonaws.com").replace(/\/+$/, "");
    const url = `${base}/model/${encodeURIComponent(profile.upstreamModel)}/converse-stream`;
    const requestBody = JSON.stringify(opts?.transformBody ? opts.transformBody(body, req) : body);
    // Diagnostics are opt-in (the host enables them) and keyed by the session
    // affinity key; they only observe the request and never change it.
    const reportCache = opts?.sessionAffinityKey
      ? opts.promptCacheDiagnostics?.({ session: opts.sessionAffinityKey, url, body: requestBody, routingSessionId: null })
      : undefined;
    const response = await fetchResponse(opts?.fetchImpl ?? fetch, url, {
      method: "POST",
      headers: requestHeaders({ "content-type": "application/json", accept: "application/vnd.amazon.eventstream", ...(profile.apiKey ? { authorization: `Bearer ${profile.apiKey}` } : {}) }, opts?.headers),
      body: requestBody, signal: opts?.signal,
    });
    if (!response.ok) throw await responseError(response);
    if (!response.body) throw new AIError("protocol_error", "Empty Bedrock response");
    const slots = new Map<number, Slot>();
    const openBlocks = new Set<number>();
    let stop: string | undefined;
    let usage: Obj = {};
    for await (const event of readAwsEvents(response.body)) {
      if (event.messageType === "exception" || event.messageType === "error") {
        const retryable = /throttling|serviceUnavailable|internalServer|modelStreamError/i.test(event.type);
        throw new AIError(/throttling/i.test(event.type) ? "rate_limited" : retryable ? "overloaded" : "protocol_error", "Bedrock stream reported an error", retryable);
      }
      const payload = obj(event.payload) ? event.payload : {};
      const index = typeof payload.contentBlockIndex === "number" ? payload.contentBlockIndex : -1;
      if (event.type === "contentBlockStart" && obj(payload.start) && obj(payload.start.toolUse)) {
        const tool = payload.start.toolUse;
        if (typeof tool.toolUseId !== "string" || typeof tool.name !== "string") throw new AIError("protocol_error", "Invalid Bedrock tool call");
        slots.set(index, { kind: "tool", id: tool.toolUseId, name: tool.name, input: "" });
        openBlocks.add(index);
        opts?.onDelta?.({ type: "tool_call_delta", toolCallId: tool.toolUseId, name: tool.name, argsDelta: "" });
      } else if (event.type === "contentBlockDelta" && obj(payload.delta)) {
        openBlocks.add(index);
        const delta = payload.delta;
        if (typeof delta.text === "string") {
          const current = slots.get(index) ?? { kind: "text" as const, text: "" };
          if (current.kind !== "text") throw new AIError("protocol_error", "Mismatched Bedrock content block");
          current.text += delta.text; slots.set(index, current);
          if (delta.text) opts?.onDelta?.({ type: "text_delta", text: delta.text });
        } else if (obj(delta.toolUse) && typeof delta.toolUse.input === "string") {
          const current = slots.get(index);
          if (!current || current.kind !== "tool") throw new AIError("protocol_error", "Bedrock tool delta has no start");
          current.input += delta.toolUse.input;
          opts?.onDelta?.({ type: "tool_call_delta", toolCallId: current.id, argsDelta: delta.toolUse.input });
        } else if (obj(delta.reasoningContent)) {
          const current = slots.get(index) ?? { kind: "thinking" as const, text: "", signature: "", redacted: "" };
          if (current.kind !== "thinking") throw new AIError("protocol_error", "Mismatched Bedrock reasoning block");
          const reason = delta.reasoningContent;
          if (typeof reason.text === "string") { current.text += reason.text; if (reason.text) opts?.onDelta?.({ type: "thinking_delta", text: reason.text }); }
          if (typeof reason.signature === "string") { current.signature += reason.signature; opts?.onDelta?.({ type: "signature_delta", signature: reason.signature }); }
          if (typeof reason.redactedContent === "string") current.redacted = appendBase64(current.redacted, reason.redactedContent);
          slots.set(index, current);
        } else throw new AIError("protocol_error", "Unsupported Bedrock content delta");
      } else if (event.type === "contentBlockStop") openBlocks.delete(index);
      else if (event.type === "messageStop" && typeof payload.stopReason === "string") stop = payload.stopReason;
      else if (event.type === "metadata" && obj(payload.usage)) usage = payload.usage;
    }
    if (!stop || openBlocks.size) throw new AIError("protocol_error", "Bedrock stream ended before completion", true);
    if (!["end_turn", "tool_use", "max_tokens", "stop_sequence"].includes(stop)) throw new AIError("invalid_request", `Bedrock stopped generation: ${stop}`);
    const blocks: ContentBlock[] = [...slots.entries()].sort(([a], [b]) => a - b).map(([, slot]) => {
      if (slot.kind === "text") return { type: "text", text: slot.text };
      if (slot.kind === "tool") return { type: "tool_use", id: slot.id, name: slot.name, input: safeJsonParseObject(slot.input) };
      return { type: "thinking", provider: "bedrock-converse", text: slot.text, ...(slot.signature ? { signature: slot.signature } : {}), ...(slot.redacted ? { redactedData: slot.redacted } : {}) };
    });
    const tokenUsage = { inputTokens: Number(usage.inputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0), ...(typeof usage.cacheReadInputTokens === "number" ? { cacheReadTokens: usage.cacheReadInputTokens } : {}), ...(typeof usage.cacheWriteInputTokens === "number" ? { cacheWriteTokens: usage.cacheWriteInputTokens } : {}) };
    reportCache?.(tokenUsage);
    return { content: blocks, stopReason: stop === "max_tokens" ? "max_tokens" : stop === "tool_use" ? "tool_use" : "end_turn", usage: tokenUsage, model: profile.upstreamModel };
  },
};

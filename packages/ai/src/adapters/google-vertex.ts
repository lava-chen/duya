import { AIError, fetchResponse, responseError, streamError } from "../errors.js";
import { flattenSystemPrompt, type ContentBlock, type ModelCompleteRequest, type ModelCompleteResponse } from "../schema.js";
import type { ModelProfileConfig } from "../registry.js";
import { imageSource, requestHeaders, type ModelAdapter, type ModelAdapterOptions } from "./types.js";
import { readSseEvents } from "./sse.js";

type RecordValue = Record<string, unknown>;
function object(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function vertexPart(block: ContentBlock, calls: Map<string, { name: string; id?: string }>): RecordValue | undefined {
  if (block.type === "text") {
    const meta = block.providerMeta?.vertex;
    return { text: block.text, ...(object(meta) && typeof meta.thoughtSignature === "string" ? { thoughtSignature: meta.thoughtSignature } : {}) };
  }
  if (block.type === "thinking") {
    if (block.provider !== "google-vertex") return undefined;
    return { text: block.text, thought: true, ...(block.signature ? { thoughtSignature: block.signature } : {}) };
  }
  if (block.type === "tool_use") {
    const original = block.providerMeta?.vertex;
    const call = object(original) && object(original.functionCall) ? original.functionCall : undefined;
    const upstreamId = typeof call?.id === "string" ? call.id : undefined;
    calls.set(block.id, { name: block.name, ...(upstreamId ? { id: upstreamId } : {}) });
    return { functionCall: { name: block.name, args: block.input, ...(upstreamId ? { id: upstreamId } : {}) }, ...(object(original) && typeof original.thoughtSignature === "string" ? { thoughtSignature: original.thoughtSignature } : {}) };
  }
  if (block.type === "tool_result") {
    const call = calls.get(block.toolUseId);
    if (!call) throw new AIError("invalid_request", "Vertex tool result has no matching tool call");
    return { functionResponse: { name: call.name, ...(call.id ? { id: call.id } : {}), response: block.ok ? { output: block.content } : { error: block.content } } };
  }
  if (block.type === "image" || block.type === "blob_ref") {
    const url = block.type === "image" ? block.url : block.uri;
    const mimeType = block.mimeType;
    if (url.startsWith("gs://") && mimeType) return { fileData: { fileUri: url, mimeType } };
    const source = imageSource(url);
    if (source.type === "url") {
      if (!mimeType) throw new AIError("invalid_request", "Vertex image URLs require a mimeType");
      return { fileData: { fileUri: source.url, mimeType } };
    }
    return { inlineData: { mimeType: source.media_type, data: source.data } };
  }
  if (block.type === "opaque" && block.provider === "google-vertex" && object(block.payload)) return block.payload;
  return undefined;
}

function buildBody(req: ModelCompleteRequest): RecordValue {
  const calls = new Map<string, { name: string; id?: string }>();
  const contents = req.messages.map((message) => ({
    role: message.role === "assistant" ? "model" : "user",
    parts: message.content.map((block) => vertexPart(block, calls)).filter((part) => part !== undefined),
  }));
  if (contents.some((message) => message.parts.length === 0)) throw new AIError("invalid_request", "Vertex message has no supported content");
  const system = flattenSystemPrompt(req.system);
  const config: RecordValue = {};
  if (req.maxTokens !== undefined) config.maxOutputTokens = req.maxTokens;
  if (req.temperature !== undefined) config.temperature = req.temperature;
  if (object(req.providerOptions?.vertexGenerationConfig)) Object.assign(config, req.providerOptions.vertexGenerationConfig);
  const body: RecordValue = { contents, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}), ...(Object.keys(config).length ? { generationConfig: config } : {}) };
  if (req.tools?.length) body.tools = [{ functionDeclarations: req.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema })) }];
  if (req.toolChoice) {
    const choice = req.toolChoice;
    const mode = typeof choice === "object" || choice === "required" ? "ANY" : choice === "none" ? "NONE" : "AUTO";
    body.toolConfig = { functionCallingConfig: { mode, ...(typeof choice === "object" ? { allowedFunctionNames: [choice.name] } : {}) } };
  }
  if (req.parallelToolCalls === false) throw new AIError("invalid_request", "Vertex does not support disabling parallel function calls");
  return body;
}

function vertexUrl(profile: ModelProfileConfig, req: ModelCompleteRequest): string {
  const project = req.providerOptions?.vertexProject;
  const location = req.providerOptions?.vertexLocation;
  if (typeof project !== "string" || !/^[a-zA-Z0-9._:-]+$/.test(project) || typeof location !== "string" || !/^[a-zA-Z0-9-]+$/.test(location)) {
    throw new AIError("invalid_request", "Vertex requires providerOptions.vertexProject and vertexLocation");
  }
  const base = (profile.baseUrl || `https://${location}-aiplatform.googleapis.com`).replace(/\/+$/, "");
  return `${base}/v1beta1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(profile.upstreamModel)}:streamGenerateContent?alt=sse`;
}

export const googleVertexAdapter: ModelAdapter = {
  async complete(profile: ModelProfileConfig, req: ModelCompleteRequest, opts?: ModelAdapterOptions): Promise<ModelCompleteResponse> {
    const body = buildBody(req);
    const response = await fetchResponse(opts?.fetchImpl ?? fetch, vertexUrl(profile, req), {
      method: "POST",
      headers: requestHeaders({ "content-type": "application/json", ...(profile.apiKey ? { authorization: `Bearer ${profile.apiKey}` } : {}) }, opts?.headers),
      body: JSON.stringify(opts?.transformBody ? opts.transformBody(body, req) : body),
      signal: opts?.signal,
    });
    if (!response.ok) throw await responseError(response);
    if (!response.body) throw new AIError("protocol_error", "Empty Vertex response");
    const blocks: ContentBlock[] = [];
    let finish: string | undefined;
    let usage: RecordValue = {};
    let callIndex = 0;
    const prefix = globalThis.crypto.randomUUID();
    const consume = (raw: unknown) => {
      if (!object(raw)) throw new AIError("protocol_error", "Invalid Vertex response");
      if (raw.error) throw streamError(raw.error);
      if (object(raw.usageMetadata)) usage = raw.usageMetadata;
      const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
      const candidate = candidates[0];
      if (!object(candidate)) {
        if (object(raw.promptFeedback)) throw new AIError("invalid_request", "Vertex rejected the prompt");
        return;
      }
      if (typeof candidate.finishReason === "string") finish = candidate.finishReason;
      const content = object(candidate.content) ? candidate.content : {};
      for (const part of Array.isArray(content.parts) ? content.parts : []) {
        if (!object(part)) continue;
        const signature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
        if (object(part.functionCall) && typeof part.functionCall.name === "string") {
          const call = part.functionCall;
          const id = typeof call.id === "string" && call.id ? call.id : `vertex_${prefix}_${callIndex++}`;
          const input = object(call.args) ? call.args : {};
          blocks.push({ type: "tool_use", id, name: call.name as string, input, providerMeta: { vertex: part } });
          opts?.onDelta?.({ type: "tool_call_delta", toolCallId: id, name: call.name as string, argsDelta: JSON.stringify(input) });
        } else if (typeof part.text === "string" && (part.text || signature)) {
          if (part.thought === true) {
            blocks.push({ type: "thinking", text: part.text, provider: "google-vertex", ...(signature ? { signature } : {}) });
            if (part.text) opts?.onDelta?.({ type: "thinking_delta", text: part.text });
          } else {
            blocks.push({ type: "text", text: part.text, ...(signature ? { providerMeta: { vertex: { thoughtSignature: signature } } } : {}) });
            if (part.text) opts?.onDelta?.({ type: "text_delta", text: part.text });
          }
        } else if (Object.keys(part).length) blocks.push({ type: "opaque", provider: "google-vertex", payload: part });
      }
    };
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const json: unknown = await response.json();
      for (const item of Array.isArray(json) ? json : [json]) consume(item);
    } else {
      for await (const event of readSseEvents(response.body)) {
        let data: unknown;
        try { data = JSON.parse(event.data); } catch { throw new AIError("protocol_error", "Invalid Vertex stream event"); }
        consume(data);
      }
    }
    if (!finish) throw new AIError("protocol_error", "Vertex stream ended before completion", true);
    if (!["STOP", "MAX_TOKENS"].includes(finish)) throw new AIError("invalid_request", `Vertex stopped generation: ${finish}`);
    const cached = typeof usage.cachedContentTokenCount === "number" ? usage.cachedContentTokenCount : 0;
    const input = typeof usage.promptTokenCount === "number" ? usage.promptTokenCount : 0;
    const output = typeof usage.candidatesTokenCount === "number" ? usage.candidatesTokenCount : 0;
    const thoughts = typeof usage.thoughtsTokenCount === "number" ? usage.thoughtsTokenCount : 0;
    return { content: blocks, stopReason: finish === "MAX_TOKENS" ? "max_tokens" : blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn", usage: { inputTokens: Math.max(0, input - cached), outputTokens: output + thoughts, ...(cached ? { cacheReadTokens: cached } : {}), ...(thoughts ? { reasoningTokens: thoughts } : {}) }, model: profile.upstreamModel };
  },
};

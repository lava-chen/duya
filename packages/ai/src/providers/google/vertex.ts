import { AIError, fetchResponse, responseError, streamError } from "../../core/errors.js";
import { flattenSystemPrompt, type ContentBlock, type ModelCompleteRequest, type ModelCompleteResponse } from "../../core/schema.js";
import type { ModelProfileConfig } from "../../catalog/legacy.js";
import { imageSource, requestHeaders, type ModelAdapter, type ModelAdapterOptions } from "../shared/adapter.js";
import { readSseEvents } from "../../transport/sse.js";
import { splitInclusivePromptUsage } from "../../usage/prompt-usage.js";

type RecordValue = Record<string, unknown>;
function object(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A streamed argument path identifies one concrete property or array element. */
function argumentPath(path: string): Array<string | number> {
  const result: Array<string | number> = [];
  let rest = path;
  if (!rest.startsWith("$") || rest.length > 4096) throw new AIError("protocol_error", "Invalid Vertex argument path");
  rest = rest.slice(1);
  while (rest) {
    const dot = /^\.([A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)/.exec(rest);
    const index = /^\[(0|[1-9]\d*)\]/.exec(rest);
    const quoted = /^\[("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\]/.exec(rest);
    if (dot) { result.push(dot[1]); rest = rest.slice(dot[0].length); }
    else if (index) {
      const value = Number(index[1]);
      if (!Number.isSafeInteger(value) || value > 100_000) throw new AIError("protocol_error", "Invalid Vertex argument index");
      result.push(value); rest = rest.slice(index[0].length);
    } else if (quoted) {
      const literal = quoted[1];
      try {
        const json = literal[0] === "'" ? `"${literal.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"` : literal;
        result.push(JSON.parse(json) as string);
      } catch { throw new AIError("protocol_error", "Invalid Vertex argument path"); }
      rest = rest.slice(quoted[0].length);
    } else throw new AIError("protocol_error", "Unsupported Vertex argument path");
    if (result.length > 100) throw new AIError("protocol_error", "Vertex argument path is too deep");
  }
  if (!result.length || typeof result[0] !== "string") throw new AIError("protocol_error", "Invalid Vertex argument path");
  return result;
}

function applyPartialArg(target: RecordValue, arg: unknown, pendingStrings: Set<string>, emptyTails: Set<string>): void {
  if (!object(arg) || typeof arg.jsonPath !== "string") throw new AIError("protocol_error", "Invalid Vertex partial argument");
  if (arg.willContinue !== undefined && typeof arg.willContinue !== "boolean") throw new AIError("protocol_error", "Invalid Vertex continuation flag");
  const segments = argumentPath(arg.jsonPath);
  const pathKey = JSON.stringify(segments);
  const keys = ["stringValue", "numberValue", "boolValue", "nullValue"].filter((key) => Object.hasOwn(arg, key));
  // Protobuf JSON can omit an empty final string fragment.
  if (keys.length === 0 && pendingStrings.has(pathKey) && arg.willContinue !== true) {
    pendingStrings.delete(pathKey);
    emptyTails.delete(pathKey);
    return;
  }
  if (keys.length !== 1) throw new AIError("protocol_error", "Invalid Vertex partial argument value");
  const key = keys[0];
  const value = arg[key];
  if ((key === "stringValue" && typeof value !== "string") || (key === "numberValue" && (typeof value !== "number" || !Number.isFinite(value))) || (key === "boolValue" && typeof value !== "boolean") || (key === "nullValue" && value !== null) || (arg.willContinue === true && key !== "stringValue")) {
    throw new AIError("protocol_error", "Invalid Vertex partial argument value");
  }
  let cursor: Record<string | number, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    const next = segments[i + 1];
    if (!Object.hasOwn(cursor, segment)) Object.defineProperty(cursor, segment, { value: typeof next === "number" ? [] : {}, writable: true, enumerable: true, configurable: true });
    const child = cursor[segment];
    if (!child || typeof child !== "object" || (typeof next === "number") !== Array.isArray(child)) throw new AIError("protocol_error", "Conflicting Vertex argument path");
    cursor = child as Record<string | number, unknown>;
  }
  const leaf = segments[segments.length - 1];
  if (typeof leaf === "number" !== Array.isArray(cursor)) throw new AIError("protocol_error", "Invalid Vertex argument path");
  const continuing = pendingStrings.has(pathKey);
  if (continuing && (typeof cursor[leaf] !== "string" || typeof value !== "string")) throw new AIError("protocol_error", "Invalid Vertex string continuation");
  if (!continuing && Object.hasOwn(cursor, leaf)) throw new AIError("protocol_error", "Duplicate Vertex argument value");
  Object.defineProperty(cursor, leaf, { value: continuing ? (cursor[leaf] as string) + value : value, writable: true, enumerable: true, configurable: true });
  // Google's parallel-call example ends a string with an empty continuing delta,
  // followed by the final empty functionCall event.
  if (continuing && value === "" && arg.willContinue === true) emptyTails.add(pathKey); else emptyTails.delete(pathKey);
  if (arg.willContinue === true) pendingStrings.add(pathKey); else pendingStrings.delete(pathKey);
}

function hasSparseArray(value: unknown): boolean {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i) || hasSparseArray(value[i])) return true;
  } else if (object(value)) return Object.values(value).some(hasSparseArray);
  return false;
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
  if (req.tools?.some((tool) => tool.strict === true)) throw new AIError("invalid_request", "Vertex function tools do not support strict mode through this adapter");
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
  if (req.tools?.length) body.tools = [{ functionDeclarations: req.tools.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.inputSchema })) }];
  if (req.toolChoice || req.providerOptions?.vertexStreamFunctionCallArguments === true) {
    const choice = req.toolChoice;
    const mode = typeof choice === "object" || choice === "required" ? "ANY" : choice === "none" ? "NONE" : "AUTO";
    body.toolConfig = { functionCallingConfig: { mode, ...(typeof choice === "object" ? { allowedFunctionNames: [choice.name] } : {}), ...(req.providerOptions?.vertexStreamFunctionCallArguments === true ? { streamFunctionCallArguments: true } : {}) } };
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
  const hostname = location === "global" ? "aiplatform.googleapis.com" : location === "us" || location === "eu" ? `aiplatform.${location}.rep.googleapis.com` : `${location}-aiplatform.googleapis.com`;
  const base = (profile.baseUrl || `https://${hostname}`).replace(/\/+$/, "");
  return `${base}/v1beta1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(profile.upstreamModel)}:streamGenerateContent?alt=sse`;
}

export const googleVertexAdapter: ModelAdapter = {
  async complete(profile: ModelProfileConfig, req: ModelCompleteRequest, opts?: ModelAdapterOptions): Promise<ModelCompleteResponse> {
    if (req.reasoningEffort) {
      const id = profile.upstreamModel.toLowerCase();
      const effort = req.reasoningEffort;
      if (effort === "xhigh") throw new AIError("invalid_request", "xhigh effort is not supported for this Vertex model; use /effort default");
      let thinkingConfig: RecordValue;
      if (/gemini-2\.5-(?:pro|flash)/.test(id)) {
        const high = id.includes("2.5-pro") ? 32768 : 24576;
        thinkingConfig = { thinkingBudget: { low: 2048, medium: 8192, high }[effort] };
      } else if (/gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id)) {
        if (id.includes("-pro") && effort === "medium") throw new AIError("invalid_request", "This Gemini Pro model supports low or high effort; use /effort default");
        thinkingConfig = { thinkingLevel: effort.toUpperCase() };
      } else {
        throw new AIError("invalid_request", "Reasoning effort is not supported for this Vertex model; use /effort default");
      }
      req = { ...req, providerOptions: { ...req.providerOptions, vertexGenerationConfig: { ...(object(req.providerOptions?.vertexGenerationConfig) ? req.providerOptions.vertexGenerationConfig : {}), thinkingConfig } } };
    }
    const body = buildBody(req);
    const url = vertexUrl(profile, req);
    const requestBody = JSON.stringify(opts?.transformBody ? opts.transformBody(body, req) : body);
    // Diagnostics are opt-in (the host enables them) and keyed by the session
    // affinity key; they only observe the request and never change it.
    const reportCache = opts?.sessionAffinityKey
      ? opts.promptCacheDiagnostics?.({ session: opts.sessionAffinityKey, url, body: requestBody, routingSessionId: null })
      : undefined;
    const response = await fetchResponse(opts?.fetchImpl ?? fetch, url, {
      method: "POST",
      headers: requestHeaders({ "content-type": "application/json", ...(profile.apiKey ? { authorization: `Bearer ${profile.apiKey}` } : {}) }, opts?.headers),
      body: requestBody,
      signal: opts?.signal,
    });
    if (!response.ok) throw await responseError(response);
    if (!response.body) throw new AIError("protocol_error", "Empty Vertex response");
    const blocks: ContentBlock[] = [];
    let finish: string | undefined;
    let usage: RecordValue = {};
    let callIndex = 0;
    const prefix = globalThis.crypto.randomUUID();
    type PendingCall = { block: Extract<ContentBlock, { type: "tool_use" }>; upstreamId?: string; signature?: string; strings: Set<string>; emptyTails: Set<string> };
    const pendingCalls = new Map<string, PendingCall>();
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
        if (object(part.functionCall) && (part.functionCall.partialArgs !== undefined || part.functionCall.willContinue === true || (typeof part.functionCall.id === "string" && pendingCalls.has(part.functionCall.id)) || (pendingCalls.size > 0 && typeof part.functionCall.name !== "string"))) {
          const call = part.functionCall;
          if ((call.willContinue !== undefined && typeof call.willContinue !== "boolean") || (call.id !== undefined && typeof call.id !== "string")) throw new AIError("protocol_error", "Invalid Vertex function continuation");
          const upstreamId = typeof call.id === "string" && call.id ? call.id : undefined;
          let key = upstreamId ?? (pendingCalls.size === 1 ? pendingCalls.keys().next().value : pendingCalls.size === 0 && typeof call.name === "string" ? `anonymous_${callIndex}` : undefined);
          if (!key) throw new AIError("protocol_error", "Ambiguous Vertex function continuation");
          let pending = pendingCalls.get(key);
          if (!pending && upstreamId && pendingCalls.size === 1 && pendingCalls.has(`anonymous_${callIndex - 1}`)) {
            const oldKey = `anonymous_${callIndex - 1}`;
            pending = pendingCalls.get(oldKey);
            pendingCalls.delete(oldKey);
            if (pending) { pending.upstreamId = upstreamId; pendingCalls.set(key, pending); }
          }
          if (!pending) {
            if (typeof call.name !== "string" || !call.name) throw new AIError("protocol_error", "Vertex function continuation has no start");
            const block: Extract<ContentBlock, { type: "tool_use" }> = { type: "tool_use", id: upstreamId ?? `vertex_${prefix}_${callIndex}`, name: call.name, input: {} };
            callIndex++;
            pending = { block, upstreamId, strings: new Set(), emptyTails: new Set() };
            pendingCalls.set(key, pending);
            blocks.push(block);
          }
          if (typeof call.name === "string" && call.name !== pending.block.name) throw new AIError("protocol_error", "Conflicting Vertex function name");
          if (typeof part.thoughtSignature === "string") pending.signature = part.thoughtSignature;
          if (call.args !== undefined) throw new AIError("protocol_error", "Mixed Vertex function argument formats");
          if (call.partialArgs !== undefined && !Array.isArray(call.partialArgs)) throw new AIError("protocol_error", "Invalid Vertex partial arguments");
          for (const arg of Array.isArray(call.partialArgs) ? call.partialArgs : []) applyPartialArg(pending.block.input, arg, pending.strings, pending.emptyTails);
          if (call.willContinue !== true) {
            if ([...pending.strings].some((path) => !pending.emptyTails.has(path)) || hasSparseArray(pending.block.input)) throw new AIError("protocol_error", "Incomplete Vertex function argument");
            pending.block.providerMeta = { vertex: { functionCall: { name: pending.block.name, args: pending.block.input, ...(pending.upstreamId ? { id: pending.upstreamId } : {}) }, ...(pending.signature ? { thoughtSignature: pending.signature } : {}) } };
            opts?.onDelta?.({ type: "tool_call_delta", toolCallId: pending.block.id, name: pending.block.name, argsDelta: JSON.stringify(pending.block.input) });
            pendingCalls.delete(key);
          }
          continue;
        }
        if (object(part.functionCall) && (typeof part.functionCall.name !== "string" || !part.functionCall.name || (part.functionCall.args !== undefined && !object(part.functionCall.args)))) {
          throw new AIError("protocol_error", "Invalid Vertex function call");
        }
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
    if (!finish || pendingCalls.size) throw new AIError("protocol_error", "Vertex stream ended before completion", true);
    if (!["STOP", "MAX_TOKENS"].includes(finish)) throw new AIError("invalid_request", `Vertex stopped generation: ${finish}`);
    const prompt = splitInclusivePromptUsage(usage.promptTokenCount, usage.cachedContentTokenCount);
    const output = typeof usage.candidatesTokenCount === "number" ? usage.candidatesTokenCount : 0;
    const thoughts = typeof usage.thoughtsTokenCount === "number" ? usage.thoughtsTokenCount : 0;
    const tokenUsage = { ...prompt, outputTokens: output + thoughts, ...(thoughts ? { reasoningTokens: thoughts } : {}) };
    reportCache?.(tokenUsage);
    return { content: blocks, stopReason: finish === "MAX_TOKENS" ? "max_tokens" : blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn", usage: tokenUsage, model: profile.upstreamModel };
  },
};

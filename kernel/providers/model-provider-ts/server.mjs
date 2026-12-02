#!/usr/bin/env node
/**
 * Kernel-native user-space Model ResourceProvider (`/models/*`).
 *
 * Bridges `duya-kerneld` `provider.invoke` / `provider.cancel` over UDS NDJSON
 * to standard OpenAI Chat Completions or Anthropic Messages HTTP+SSE APIs.
 * Zero external npm dependencies (uses Node 22 native `fetch`).
 */
import fs from "node:fs";
import net from "node:net";
import { connectClient } from "../../sdks/typescript/packages/client-sdk/index.mjs";

function parseArgs(argv) {
  const opts = {
    socket: null,
    kernelSocket: null,
    prefix: "/models/",
    modelId: "default",
    protocol: process.env.DUYA_MODEL_PROTOCOL ?? "openai",
    baseUrl: process.env.DUYA_MODEL_BASE_URL ?? null,
    apiKey:
      process.env.DUYA_MODEL_API_KEY ??
      process.env.OPENAI_API_KEY ??
      process.env.ANTHROPIC_API_KEY ??
      "",
    upstreamModel: process.env.DUYA_MODEL_NAME ?? null,
    inputMicrosPerMTok: Number(process.env.DUYA_MODEL_INPUT_MICROS_PER_MTOK ?? 0),
    outputMicrosPerMTok: Number(process.env.DUYA_MODEL_OUTPUT_MICROS_PER_MTOK ?? 0),
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--socket") opts.socket = argv[++i];
    else if (a === "--kernel-socket") opts.kernelSocket = argv[++i];
    else if (a === "--prefix") opts.prefix = argv[++i];
    else if (a === "--model-id") opts.modelId = argv[++i];
    else if (a === "--protocol") opts.protocol = argv[++i];
    else if (a === "--base-url") opts.baseUrl = argv[++i];
    else if (a === "--api-key") opts.apiKey = argv[++i];
    else if (a === "--upstream-model") opts.upstreamModel = argv[++i];
    else if (a === "--input-micros-per-mtok") opts.inputMicrosPerMTok = Number(argv[++i]);
    else if (a === "--output-micros-per-mtok") opts.outputMicrosPerMTok = Number(argv[++i]);
    else if (!a.startsWith("--") && !opts.socket) opts.socket = a;
  }

  if (!opts.socket) {
    console.error(
      "usage: node server.mjs --socket <uds> [--kernel-socket <uds>] [--protocol openai|anthropic] [--base-url <url>] [--api-key <key>] [--model-id <id>] [--upstream-model <name>]",
    );
    process.exit(1);
  }
  if (!opts.prefix.endsWith("/")) opts.prefix += "/";
  if (!opts.baseUrl) {
    opts.baseUrl =
      opts.protocol === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com";
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}

function writeFrame(sock, frame) {
  if (!sock.destroyed) {
    sock.write(`${JSON.stringify(frame)}\n`);
  }
}

function normalizeMessages(args) {
  if (Array.isArray(args?.messages) && args.messages.length > 0) {
    return args.messages;
  }
  const prompt = String(args?.prompt ?? "");
  return [{ role: "user", content: prompt }];
}

function estimateCostMicros(opts, inputTokens, outputTokens) {
  const inCost = Math.round((inputTokens * opts.inputMicrosPerMTok) / 1_000_000);
  const outCost = Math.round((outputTokens * opts.outputMicrosPerMTok) / 1_000_000);
  return inCost + outCost;
}

async function* readSseEvents(body) {
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const rawEvent = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let eventType = "message";
      const dataLines = [];
      for (const rawLine of rawEvent.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) {
          eventType = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        yield { event: eventType, data: dataLines.join("\n") };
      }
    }
  }
  if (buf.trim()) {
    const dataLines = [];
    let eventType = "message";
    for (const rawLine of buf.split(/\r?\n/)) {
      if (rawLine.startsWith("event:")) eventType = rawLine.slice(6).trim();
      else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      yield { event: eventType, data: dataLines.join("\n") };
    }
  }
}

async function invokeOpenAi(opts, modelName, args, wantStream, onDelta, signal) {
  const messages = normalizeMessages(args);
  const body = {
    model: modelName,
    messages: args?.system
      ? [{ role: "system", content: String(args.system) }, ...messages]
      : messages,
    stream: Boolean(wantStream),
  };
  if (wantStream) {
    body.stream_options = { include_usage: true };
  }
  if (args?.max_tokens != null) body.max_tokens = Number(args.max_tokens);
  if (args?.temperature != null) body.temperature = Number(args.temperature);
  if (Array.isArray(args?.tools) && args.tools.length > 0) body.tools = args.tools;

  const headers = { "content-type": "application/json" };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

  const resp = await fetch(`${opts.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    const err = new Error(`upstream OpenAI HTTP ${resp.status}: ${errText.slice(0, 500)}`);
    err.retryable = resp.status === 429 || resp.status >= 500;
    throw err;
  }

  let text = "";
  let finishReason = null;
  let inputTokens = 0;
  let outputTokens = 0;
  const toolCallsByIdx = new Map();

  if (!wantStream) {
    const json = await resp.json();
    const choice = json?.choices?.[0];
    text = choice?.message?.content ?? "";
    finishReason = choice?.finish_reason ?? "stop";
    inputTokens = Number(json?.usage?.prompt_tokens ?? 0);
    outputTokens = Number(json?.usage?.completion_tokens ?? 0);
    const toolCalls = choice?.message?.tool_calls ?? [];
    return { text, finishReason, toolCalls, inputTokens, outputTokens };
  }

  let chunkIdx = 0;
  for await (const ev of readSseEvents(resp.body)) {
    if (ev.data === "[DONE]") break;
    let parsed;
    try {
      parsed = JSON.parse(ev.data);
    } catch {
      continue;
    }
    if (parsed.usage) {
      inputTokens = Number(parsed.usage.prompt_tokens ?? inputTokens);
      outputTokens = Number(parsed.usage.completion_tokens ?? outputTokens);
    }
    const choice = parsed?.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string" && delta.content.length > 0) {
      text += delta.content;
      onDelta(chunkIdx++, { token: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const cur = toolCallsByIdx.get(idx) ?? {
          id: tc.id ?? "",
          type: tc.type ?? "function",
          function: { name: "", arguments: "" },
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        toolCallsByIdx.set(idx, cur);
      }
    }
  }

  const toolCalls = [...toolCallsByIdx.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  return {
    text,
    finishReason: finishReason ?? "stop",
    toolCalls,
    inputTokens,
    outputTokens,
  };
}

async function invokeAnthropic(opts, modelName, args, wantStream, onDelta, signal) {
  const messages = normalizeMessages(args).filter((m) => m.role !== "system");
  const body = {
    model: modelName,
    max_tokens: Number(args?.max_tokens ?? 1024),
    messages,
    stream: Boolean(wantStream),
  };
  if (args?.system) body.system = String(args.system);
  if (args?.temperature != null) body.temperature = Number(args.temperature);
  if (Array.isArray(args?.tools) && args.tools.length > 0) body.tools = args.tools;

  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (opts.apiKey) headers["x-api-key"] = opts.apiKey;

  const resp = await fetch(`${opts.baseUrl}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    const err = new Error(`upstream Anthropic HTTP ${resp.status}: ${errText.slice(0, 500)}`);
    err.retryable = resp.status === 429 || resp.status >= 500;
    throw err;
  }

  if (!wantStream) {
    const json = await resp.json();
    const text = (json?.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const toolCalls = (json?.content ?? []).filter((b) => b.type === "tool_use");
    return {
      text,
      finishReason: json?.stop_reason ?? "end_turn",
      toolCalls,
      inputTokens: Number(json?.usage?.input_tokens ?? 0),
      outputTokens: Number(json?.usage?.output_tokens ?? 0),
    };
  }

  let text = "";
  let finishReason = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let chunkIdx = 0;

  for await (const ev of readSseEvents(resp.body)) {
    let parsed;
    try {
      parsed = JSON.parse(ev.data);
    } catch {
      continue;
    }
    if (parsed.type === "message_start" && parsed.message?.usage) {
      inputTokens = Number(parsed.message.usage.input_tokens ?? inputTokens);
    } else if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
      const tok = parsed.delta.text ?? "";
      if (tok) {
        text += tok;
        onDelta(chunkIdx++, { token: tok });
      }
    } else if (parsed.type === "message_delta") {
      if (parsed.delta?.stop_reason) finishReason = parsed.delta.stop_reason;
      if (parsed.usage?.output_tokens != null) {
        outputTokens = Number(parsed.usage.output_tokens);
      }
    }
  }

  return {
    text,
    finishReason: finishReason ?? "end_turn",
    toolCalls: [],
    inputTokens,
    outputTokens,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    fs.unlinkSync(opts.socket);
  } catch {}

  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    const inflight = new Map();

    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.frame !== "call") continue;

        if (frame.op === "provider.cancel") {
          const ac = inflight.get(frame.payload?.target_call_id);
          if (ac) ac.abort();
          continue;
        }

        if (frame.op === "provider.invoke") {
          const { resource, action, args, stream } = frame.payload ?? {};
          if (action !== "complete") {
            writeFrame(sock, {
              frame: "reply",
              id: frame.id,
              ok: false,
              error: {
                code: "RESOURCE_NOT_FOUND",
                message: `unsupported model action: ${resource}:${action}`,
                retryable: false,
              },
            });
            continue;
          }

          const ac = new AbortController();
          inflight.set(frame.id, ac);

          const suffix = resource.startsWith(opts.prefix)
            ? resource.slice(opts.prefix.length)
            : opts.modelId;
          const upstreamModel =
            args?.model ?? opts.upstreamModel ?? (suffix || opts.modelId);

          const onDelta = (chunkIndex, data) => {
            writeFrame(sock, {
              frame: "push",
              kind: "delta",
              actor_id: "model-provider",
              call_id: frame.id,
              chunk_index: chunkIndex,
              data,
            });
          };

          const run =
            opts.protocol === "anthropic"
              ? invokeAnthropic(opts, upstreamModel, args ?? {}, Boolean(stream), onDelta, ac.signal)
              : invokeOpenAi(opts, upstreamModel, args ?? {}, Boolean(stream), onDelta, ac.signal);

          run
            .then((res) => {
              inflight.delete(frame.id);
              const costMicros = estimateCostMicros(opts, res.inputTokens, res.outputTokens);
              writeFrame(sock, {
                frame: "reply",
                id: frame.id,
                ok: true,
                result: {
                  output: {
                    text: res.text,
                    finish_reason: res.finishReason,
                    model: upstreamModel,
                    tool_calls: res.toolCalls,
                  },
                  usage: {
                    input_tokens: res.inputTokens,
                    output_tokens: res.outputTokens,
                    cost_micros_usd: costMicros,
                    invocations: 1,
                    read_bytes: 0,
                  },
                },
              });
            })
            .catch((err) => {
              inflight.delete(frame.id);
              const cancelled = ac.signal.aborted || err?.name === "AbortError";
              writeFrame(sock, {
                frame: "reply",
                id: frame.id,
                ok: false,
                error: {
                  code: cancelled ? "CANCELLED" : "DRIVER_ERROR",
                  message: String(err?.message ?? err),
                  retryable: Boolean(!cancelled && err?.retryable),
                },
              });
            });
        }
      }
    });

    sock.on("close", () => {
      for (const ac of inflight.values()) ac.abort();
      inflight.clear();
    });
  });

  await new Promise((resolve) => server.listen(opts.socket, resolve));

  let kernelClient = null;
  if (opts.kernelSocket) {
    kernelClient = await connectClient(opts.kernelSocket);
    await kernelClient.resources.registerProvider({
      prefix: opts.prefix,
      endpoint: { type: "unix_socket", path: opts.socket },
      descriptors: [
        {
          resource: `${opts.prefix}${opts.modelId}`,
          action: "complete",
          description: `${opts.protocol} streaming model completion provider`,
          args_schema: {
            type: "object",
            properties: {
              prompt: { type: "string" },
              messages: { type: "array" },
              system: { type: "string" },
              max_tokens: { type: "integer" },
              temperature: { type: "number" },
              model: { type: "string" },
              tools: { type: "array" },
            },
          },
          result_schema: null,
          side_effect: false,
          fast_path: false,
        },
      ],
    });
  }

  console.error(
    `model-provider listening on ${opts.socket} (protocol=${opts.protocol}, base=${opts.baseUrl}, prefix=${opts.prefix})`,
  );

  const shutdown = async () => {
    try {
      if (kernelClient) {
        await kernelClient.resources.unregisterProvider(opts.prefix).catch(() => {});
        kernelClient.close();
      }
    } finally {
      server.close(() => process.exit(0));
    }
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("model-provider fatal:", err);
  process.exit(1);
});

import { DecisionError } from "../../inference/decision/protocol.js";

export interface DecisionHttpOptions {
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) return undefined;
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let data = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return undefined;
      data += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(data + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
    throw error;
  } finally {
    // Do not wait for the remote stream to acknowledge cancellation.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only trusted adapters choose the fixed endpoint. No redirects, retries, or raw diagnostics. */
export async function postDecisionJson(endpoint: string, body: string, options: DecisionHttpOptions,
  maxResponseBytes = 32 * 1024): Promise<unknown> {
  if (typeof options?.apiKey !== "string" || options.apiKey.length > 4096 || !/^[!-~]+$/u.test(options.apiKey)) {
    throw new DecisionError("invalid_credentials");
  }
  if (options.signal?.aborted) throw new DecisionError("cancelled");
  const deadline = AbortSignal.timeout(10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const response = await (options.fetch ?? globalThis.fetch)(endpoint, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body,
    });
    signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new DecisionError("upstream");
    }
    const decoded = await readBoundedJson(response, maxResponseBytes);
    signal.throwIfAborted();
    return decoded;
  } catch (error) {
    if (options.signal?.aborted) throw new DecisionError("cancelled");
    if (deadline.aborted) throw new DecisionError("timeout");
    if (error instanceof DecisionError && error.code === "upstream") throw error;
    throw new DecisionError("transport");
  }
}

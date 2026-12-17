import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import { awaitLease, Decision, DecisionBatch, Generation, Realtime, type DecisionBatchRequest, type DecisionRequest,
  type GenerationRequest, type ProviderRoute, type RealtimeInferenceSession } from "@duya/ai/inference";
import type { RealtimeEvent, RealtimeInput, RealtimeToolDeclaration, RealtimeToolResponse } from "@duya/ai/realtime";
import { createInferenceCallerBoundary, type InferenceCaller } from "./model-inference-caller.js";
import { generateForCaller } from "./model-inference-generation.js";
import { decideForCaller } from "./model-inference-realtime.js";
import { inferenceGrant, type HostInferenceLease, type TrustedInferenceHost } from "./model-inference-host.js";

const PREFIX = "/ext/model-inference/";
const MAX_FRAME = 512 * 1024;
const MAX_CALLS = 32;
const MAX_SESSIONS = 16;
const IDLE_MS = 120_000;
type ObjectValue = Record<string, unknown>;
type Identity = { actorId: string; actorEpoch: number; cancelGeneration: number };
type LiveSession = {
  identity: Identity;
  resource: string;
  openCallId: string;
  caller: InferenceCaller;
  lease: HostInferenceLease;
  session: RealtimeInferenceSession;
  events: AsyncIterator<RealtimeEvent>;
  timer?: NodeJS.Timeout;
  readAhead?: Promise<IteratorResult<RealtimeEvent>>;
  reading: boolean;
  writing: boolean;
};
const denied = () => new Error("Model inference ingress denied");
function record(value: unknown): value is ObjectValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function fields(object: ObjectValue, names: string[]) {
  if (Object.keys(object).some(key => !names.includes(key))) throw denied();
}
function bytes(value: unknown, max: number): Uint8Array {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) throw denied();
  const output = Buffer.from(value, "base64");
  if (output.byteLength > max || output.toString("base64") !== value) throw denied();
  return output;
}
function parseInput(value: unknown): RealtimeInput {
  if (!record(value)) throw denied();
  if (value.type === "text" && typeof value.text === "string" && Buffer.byteLength(value.text) <= 16_384) {
    fields(value, ["type", "text"]);
    return { type: "text", text: value.text };
  }
  if (value.type === "audio") {
    fields(value, ["type", "pcm16le"]);
    const pcm16le = bytes(value.pcm16le, 48_000);
    if (pcm16le.byteLength % 2 !== 0) throw denied();
    return { type: "audio", pcm16le };
  }
  if (value.type === "frame" && (value.mimeType === "image/jpeg" || value.mimeType === "image/png")) {
    fields(value, ["type", "bytes", "mimeType"]);
    return { type: "frame", bytes: bytes(value.bytes, 256 * 1024), mimeType: value.mimeType };
  }
  throw denied();
}

function parseTools(value: unknown): readonly RealtimeToolDeclaration[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 16 || Buffer.byteLength(JSON.stringify(value)) > 64 * 1024) throw denied();
  return value.map(tool => {
    if (!record(tool)) throw denied();
    fields(tool, ["name", "description", "parameters", "execution"]);
    if (typeof tool.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(tool.name) ||
        (tool.description !== undefined && (typeof tool.description !== "string" || tool.description.length > 4096)) ||
        !record(tool.parameters) || (tool.execution !== undefined && tool.execution !== "blocking" && tool.execution !== "concurrent")) throw denied();
    return { name: tool.name, description: tool.description, parameters: tool.parameters, execution: tool.execution };
  });
}
function parseToolResponses(value: unknown): readonly RealtimeToolResponse[] {
  if (!Array.isArray(value) || value.length > 16 || Buffer.byteLength(JSON.stringify(value)) > 64 * 1024) throw denied();
  return value.map(response => {
    if (!record(response)) throw denied();
    fields(response, ["id", "name", "response", "delivery"]);
    if (typeof response.id !== "string" || response.id.length > 256 || typeof response.name !== "string" ||
      response.name.length > 64 || !record(response.response) || (response.delivery !== undefined &&
      response.delivery !== "silent" && response.delivery !== "when-idle" && response.delivery !== "interrupt")) throw denied();
    return { id: response.id, name: response.name, response: response.response, delivery: response.delivery };
  });
}

function parseGeneration(value: unknown): GenerationRequest {
  if (!record(value)) throw denied();
  fields(value, ["messages", "system", "maxTokens"]);
  if (!Array.isArray(value.messages) || value.messages.length > 128 ||
      (value.system !== undefined && typeof value.system !== "string") ||
      (value.maxTokens !== undefined && (typeof value.maxTokens !== "number" || !Number.isSafeInteger(value.maxTokens) ||
        value.maxTokens < 1 || value.maxTokens > 8192))) throw denied();
  const messages = value.messages.map(message => {
    if (!record(message) || (message.role !== "user" && message.role !== "assistant") ||
        !Array.isArray(message.content) || message.content.length > 64) throw denied();
    fields(message, ["role", "content"]);
    return { role: message.role, content: message.content.map(block => {
      if (!record(block) || block.type !== "text" || typeof block.text !== "string") throw denied();
      fields(block, ["type", "text"]);
      return { type: "text" as const, text: block.text };
    }) } as GenerationRequest["messages"][number];
  });
  return { messages, system: value.system, maxTokens: value.maxTokens };
}
function parseSingleDecision(value: unknown): DecisionRequest {
  if (!record(value) || !record(value.question)) throw denied();
  fields(value, ["input", "question"]);
  fields(value.question, ["name", "instructions", "choices"]);
  if (typeof value.input !== "string" || typeof value.question.name !== "string" ||
      typeof value.question.instructions !== "string" || !Array.isArray(value.question.choices) ||
      value.question.choices.length < 2 || value.question.choices.length > 16) throw denied();
  return {
    input: value.input,
    question: { name: value.question.name, instructions: value.question.instructions,
      choices: value.question.choices.map(choice => {
        if (!record(choice) || typeof choice.value !== "string" ||
            (choice.description !== undefined && typeof choice.description !== "string")) throw denied();
        fields(choice, ["value", "description"]);
        return { value: choice.value, description: choice.description };
      }),
    },
  };
}
function wireEvent(event: RealtimeEvent): ObjectValue {
  return event.type === "audio"
    ? { ...event, pcm16le: Buffer.from(event.pcm16le).toString("base64") } : event;
}

export interface InferenceIngressOptions {
  /** Trusted local Kernel administration socket path. Never use the renderer/WS descriptor. */
  readonly kernelSocket: string;
  /** Trusted local Kernel SDK connection for exact grant lookup and lease/watch ownership. */
  readonly kernel: KernelClient;
  readonly host: TrustedInferenceHost;
  readonly routes: readonly ProviderRoute[];
}

/** Mount only after trusted Host startup explicitly chooses reviewed, independently granted routes. */
export async function mountInferenceIngress(options: InferenceIngressOptions): Promise<{ close(): void }> {
  if (!isAbsolute(options.kernelSocket) || !options.routes.length || options.routes.length > 32) throw denied();
  const boundary = createInferenceCallerBoundary(options.host);
  const routes = new Map<string, ProviderRoute>();
  for (const route of options.routes) {
    const key = inferenceGrant(route).resource_pattern;
    if (routes.has(key) || !([Realtime.id, Generation.id, Decision.id, DecisionBatch.id] as readonly string[]).includes(route.capabilityId)) throw denied();
    routes.set(key, Object.freeze({ ...route, model: Object.freeze({ ...route.model }) }));
  }

  const sessions = new Map<string, LiveSession>();
  const closing = new WeakSet<RealtimeInferenceSession>();
  const closeSession = (session: RealtimeInferenceSession) => {
    if (closing.has(session)) return;
    closing.add(session);
    void Promise.resolve().then(() => session.close()).catch(() => {});
  };
  const openedByCall = new Map<string, string>();
  const pending = new Map<string, AbortController>();
  let openings = 0;
  let stopped = false;
  let mounted = false;
  let detachKernel: (() => void) | undefined;
  let socket: Socket | undefined;

  const remove = (id: string) => {
    const value = sessions.get(id);
    if (!value) return;
    sessions.delete(id);
    openedByCall.delete(value.openCallId);
    clearTimeout(value.timer);
    boundary.unbind(value.caller);
    value.lease.close();
    closeSession(value.session);
  };
  const close = () => {
    if (stopped) return;
    stopped = true;
    detachKernel?.();
    for (const controller of pending.values()) controller.abort(denied());
    pending.clear();
    for (const id of sessions.keys()) remove(id);
    socket?.destroy();
  };
  const heartbeat = (id: string, session: LiveSession) => {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => remove(id), IDLE_MS);
    session.timer.unref();
  };

  async function invoke(callId: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (!record(payload) || typeof payload.resource !== "string" || payload.action !== "open_model_inference" ||
        typeof payload.actor_id !== "string" || !Number.isSafeInteger(payload.actor_epoch) ||
        !Number.isSafeInteger(payload.cancel_gen) || !record(payload.args)) throw denied();
    const route = routes.get(payload.resource);
    if (!route) throw denied();
    const identity = { actorId: payload.actor_id, actorEpoch: payload.actor_epoch as number, cancelGeneration: payload.cancel_gen as number };
    const args = payload.args;

    if (args.op === "open" || args.op === "generate" || args.op === "decide" || args.op === "decide_batch") {
      const required = args.op === "open" ? Realtime.id : args.op === "generate" ? Generation.id
        : args.op === "decide" ? Decision.id : DecisionBatch.id;
      if (route.capabilityId !== required) throw denied();
      fields(args, args.op === "open" ? ["op", "instructions", "tools"] : ["op", "request"]);
      if (args.op === "open" && sessions.size + openings >= MAX_SESSIONS) throw denied();
      openings++;
      let caller: InferenceCaller | undefined;
      let adopted = false;
      const abandon = () => { if (caller) boundary.unbind(caller); };
      signal.addEventListener("abort", abandon, { once: true });
      try {
        const { grants } = await awaitLease(signal, () => options.kernel.resources.grants(identity.actorId));
        const now = Date.now();
        const matches = grants.filter(grant => grant.actor_id === identity.actorId &&
          grant.resource_pattern === payload.resource && grant.policy === "allow" && grant.revoked_at_ms == null &&
          (grant.expires_at_ms == null || grant.expires_at_ms > now) &&
          grant.actions.length === 1 && grant.actions[0] === payload.action);
        if (matches.length !== 1) throw denied();
        signal.throwIfAborted();
        caller = boundary.bind({ ...identity, grantId: matches[0]!.grant_id }, route);
        if (args.op === "generate") {
          return await generateForCaller(boundary, caller, parseGeneration(args.request), { signal });
        }
        if (args.op === "decide") {
          return await decideForCaller(boundary, caller, parseSingleDecision(args.request), { signal });
        }
        if (args.op === "decide_batch") {
          const request = args.request;
          if (!record(request) || !record(request.state) || !Array.isArray(request.questions)) throw denied();
          fields(request, ["state", "questions"]);
          // The mounted ModelRuntime validates the complete contract and exact route limits.
          const { session: result, lease } = await boundary.openSession(caller, DecisionBatch,
            service => service.decideBatch(request as unknown as DecisionBatchRequest, { signal }));
          try {
            if (result.usage?.status === "complete") lease.settle();
            return result;
          } finally { lease.close(); }
        }
        if (args.instructions !== undefined && (typeof args.instructions !== "string" || args.instructions.length > 16_384)) throw denied();
        const request = { instructions: args.instructions, tools: parseTools(args.tools) };
        const opened = await boundary.openSession(caller, Realtime, async (service, lease) => {
          const session = await service.open(request, { signal: lease.signal });
          // A provider that returns a late session after cancellation cannot leak ownership.
          if (lease.signal.aborted) {
            closeSession(session);
            throw denied();
          }
          lease.signal.addEventListener("abort", () => closeSession(session), { once: true });
          return session;
        });
        const id = randomUUID();
        const entry: LiveSession = { ...opened, identity, resource: payload.resource, openCallId: callId, caller, events: opened.session.events()[Symbol.asyncIterator](), reading: false, writing: false };
        opened.lease.assertActive();
        signal.throwIfAborted();
        sessions.set(id, entry);
        openedByCall.set(callId, id);
        adopted = true;
        opened.lease.signal.addEventListener("abort", () => remove(id), { once: true });
        heartbeat(id, entry);
        return { session_id: id, capabilities: opened.session.capabilities };
      } finally {
        openings--;
        signal.removeEventListener("abort", abandon);
        if (!adopted) abandon();
      }
    }

    if (route.capabilityId !== Realtime.id || typeof args.session_id !== "string") throw denied();
    const id = args.session_id;
    const state = sessions.get(id);
    if (!state || state.identity.actorId !== identity.actorId || state.identity.actorEpoch !== identity.actorEpoch ||
        state.identity.cancelGeneration !== identity.cancelGeneration) throw denied();
    state.lease.assertActive();
    // The session must also be pinned to the exact inference resource, not merely the actor/epoch.
    if (state.resource !== payload.resource) throw denied();
    heartbeat(id, state);
    const stateSignal = AbortSignal.any([signal, state.lease.signal]);
    const end = () => remove(id);
    if (args.op === "close") { fields(args, ["op", "session_id"]); end(); return { ok: true }; }
    signal.addEventListener("abort", end, { once: true });
    try {
      if (args.op === "read") {
        fields(args, ["op", "session_id"]);
        if (state.reading) throw denied();
        state.reading = true;
        try {
          // One upstream next() per session, retained across idle replies. No duplicate or orphan readers.
          state.readAhead ??= state.events.next();
          // An idle read can leave its underlying iterator waiting until a later request.
          void state.readAhead.catch(() => {});
          let cancelIdle = () => {};
          let event: IteratorResult<RealtimeEvent> | undefined;
          try {
            event = await awaitLease(stateSignal, () => Promise.race([
              state.readAhead!,
              new Promise<undefined>(resolve => {
                const timer = setTimeout(() => resolve(undefined), 750);
                cancelIdle = () => clearTimeout(timer);
              }),
            ]));
          } finally { cancelIdle(); }
          if (!event) return { done: false };
          state.readAhead = undefined;
          if (event.done) { end(); return { done: true }; }
          state.lease.assertActive();
          return { done: false, event: wireEvent(event.value) };
        } finally { state.reading = false; }
      }
      if (state.writing) throw denied();
      state.writing = true;
      try {
        if (args.op === "send") {
          fields(args, ["op", "session_id", "input"]);
          const input = parseInput(args.input);
          await awaitLease(stateSignal, () => state.session.send(input));
        } else if (args.op === "tool_responses") {
          fields(args, ["op", "session_id", "responses"]);
          const responses = parseToolResponses(args.responses);
          if (!state.session.sendToolResponses) throw denied();
          await awaitLease(stateSignal, () => state.session.sendToolResponses!(responses));
        } else throw denied();
        state.lease.assertActive();
        return { ok: true };
      } finally { state.writing = false; }
    } finally { signal.removeEventListener("abort", end); }
  }

  // Use a single Host-initiated local connection for registration, invocations and cancellations.
  // There is no listening Host endpoint and no caller-supplied identity accepted.
  let completeRegistration!: () => void;
  let failRegistration!: (error: Error) => void;
  const registration = new Promise<void>((resolve, reject) => { completeRegistration = resolve; failRegistration = reject; });
  const send = (frame: unknown) => {
    if (stopped || !socket) return;
    const payload = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(payload) > MAX_FRAME || socket.writableLength + Buffer.byteLength(payload) > MAX_FRAME * 2) {
      close(); return;
    }
    socket.write(payload);
  };
  const reject = (id: string) => send({ frame: "reply", id, ok: false,
    error: { code: "DRIVER_ERROR", message: "Inference request denied or unavailable", retryable: false } });
  function receive(line: string): void {
    let frame: ObjectValue;
    try { const parsed = JSON.parse(line); if (!record(parsed)) throw denied(); frame = parsed; }
    catch { close(); return; }
    if (!mounted && frame.frame === "reply" && frame.id === "register-inference-host") {
      if (frame.ok !== true) { failRegistration(denied()); close(); return; }
      mounted = true; completeRegistration(); return;
    }
    if (!mounted || frame.frame !== "call" || typeof frame.id !== "string" || !/^inference_[0-9A-HJKMNP-TV-Z]{26}$/.test(frame.id)) {
      close(); return;
    }
    const id = frame.id;
    if (frame.op === "inference.cancel") {
      pending.get(id)?.abort(denied());
      const opened = openedByCall.get(id);
      if (opened) remove(opened);
      return;
    }
    if (frame.op !== "inference.invoke" || pending.size >= MAX_CALLS || pending.has(id)) { reject(id); return; }
    const controller = new AbortController();
    pending.set(id, controller);
    void invoke(id, frame.payload, controller.signal).then(result => {
      if (!controller.signal.aborted) send({ frame: "reply", id, ok: true, result });
    }, () => {
      if (!controller.signal.aborted) reject(id);
    }).finally(() => { pending.delete(id); });
  }
  // SDK control socket closure also closes the owning reverse connection and every session.
  detachKernel = options.kernel.onClose(close);
  socket = createConnection({ path: options.kernelSocket });
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(line) > MAX_FRAME) { close(); return; }
      receive(line);
      if (stopped) return;
    }
    if (Buffer.byteLength(buffer) > MAX_FRAME) close();
  });
  socket.once("connect", () => send({ frame: "call", id: "register-inference-host", op: "resources.register_inference_host", payload: {
    prefix: PREFIX, endpoint: { type: "current_connection" }, disconnect_with_owner: true,
    descriptors: [...routes.keys()].map(resource => ({ resource, action: "open_model_inference", args_schema: {} as JsonValue,
      result_schema: {} as JsonValue, side_effect: false, fast_path: false })),
  } }));
  socket.once("error", () => { failRegistration(denied()); close(); });
  socket.once("close", () => { failRegistration(denied()); close(); });
  const timeout = setTimeout(() => { failRegistration(denied()); close(); }, 3000);
  try { await registration; }
  finally { clearTimeout(timeout); }
  return { close };
}

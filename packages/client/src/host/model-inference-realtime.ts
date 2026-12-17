import { performance } from "node:perf_hooks";
import type { ModelProfile, ModelRuntime } from "@duya/ai";
import {
  awaitLease, Decision, Realtime, type CapabilityRegistry, type DecisionRequest, type DecisionResult,
  type InferenceOptions, type LeaseGuard, type ProviderRoute, type RealtimeInferenceSession, type UsageMeasurement,
} from "@duya/ai/inference";
import {
  GEMINI_LIVE_WEBSOCKET_ENDPOINT, OPENAI_REALTIME_WEBSOCKET_ENDPOINT,
  type RealtimeEvent, type RealtimeInput, type RealtimeOpenOptions, type RealtimeSession,
  type RealtimeToolDeclaration, type RealtimeToolResponse, type RealtimeUsageObservation,
} from "@duya/ai/realtime";
import type { InferenceCaller, InferenceCallerBoundary } from "./model-inference-caller.js";
import { inferenceGrant, type HostInferenceLease } from "./model-inference-host.js";

const CLOSE_ERROR = "Model inference session is closed";
const MAX_RESPONSE_RECEIPTS = 2048;
const OBSERVED_DIMENSIONS = [
  ["inputTokens", "reported.input"], ["outputTokens", "reported.output"],
  ["totalTokens", "reported.total"], ["cachedInputTokens", "reported.cached-input"],
  ["reasoningTokens", "reported.reasoning"],
] as const;
type NativeRuntime = Pick<ModelRuntime, "openRealtimeSession" | "supportsRealtimeProfile" | "decide">;
type RealtimeRequest = Omit<RealtimeOpenOptions, "modelId" | "signal">;
type FirstPartyIdentity = Pick<ModelProfile, "providerId" | "modelId">;

export function firstPartyInferenceEndpoint(capabilityId: ProviderRoute["capabilityId"], model: FirstPartyIdentity): string {
  // Reviewed HTTPS equivalent of the fixed WSS path (authentication and routing
  // query parameters remain private to the adapter). Not the chat-completions base URL.
  if (capabilityId === Realtime.id && model.providerId === "google" && model.modelId === "gemini-4-live") {
    return GEMINI_LIVE_WEBSOCKET_ENDPOINT.replace(/^wss:/, "https:");
  }
  if (capabilityId === Realtime.id && model.providerId === "openai" && model.modelId === "gpt-realtime-2.1") {
    return OPENAI_REALTIME_WEBSOCKET_ENDPOINT.replace(/^wss:/, "https:");
  }
  if (capabilityId === Decision.id && model.providerId === "openai" && model.modelId === "gpt-6-luna") {
    return "https://api.openai.com/v1/decisions";
  }
  throw new Error("Unsupported first-party model inference route");
}

function reviewedProfile(route: ProviderRoute, profile: ModelProfile, capability: ProviderRoute["capabilityId"]) {
  inferenceGrant(route);
  if (route.capabilityId !== capability || route.endpoint !== firstPartyInferenceEndpoint(capability, profile) ||
      route.accountId !== profile.accountId || route.profileId !== profile.id ||
      route.model.providerId !== profile.providerId || route.model.modelId !== profile.modelId ||
      profile.baseUrlOverride !== undefined || profile.providerOptions !== undefined) {
    throw new Error("First-party profile does not match the reviewed route");
  }
  return structuredClone(profile);
}

function dispositionLease(candidate: LeaseGuard): HostInferenceLease {
  if (!("assertActive" in candidate) || typeof candidate.assertActive !== "function" ||
      !("close" in candidate) || typeof candidate.close !== "function" ||
      !("settle" in candidate) || typeof candidate.settle !== "function") {
    throw new Error("First-party inference requires a trusted Host lease");
  }
  return candidate as HostInferenceLease;
}

function checkOptions(options?: InferenceOptions) {
  if (options?.previousState !== undefined || options?.extension !== undefined) {
    throw new Error("Provider extensions and session resumption are unavailable on this route");
  }
}

function finishTransport(session: RealtimeSession): void {
  void Promise.resolve().then(() => session.close()).catch(() => {});
}

class GovernedRealtime implements RealtimeInferenceSession {
  readonly capabilities: RealtimeSession["capabilities"];
  private readonly signal: AbortSignal;
  private claimed = false;
  private waiting = false;
  private writing = false;
  private ended = false;
  private providerClosing = false;
  private readonly seenResponses = new Set<string>();
  private readonly tokenSums = new Map<string, number>();

  constructor(private readonly raw: RealtimeSession, private readonly lease: HostInferenceLease,
    private readonly provider: string, optionSignal?: AbortSignal) {
    this.capabilities = Object.freeze({ ...raw.capabilities });
    this.signal = optionSignal ? AbortSignal.any([lease.signal, optionSignal]) : lease.signal;
    if (this.signal.aborted) this.stop();
    else this.signal.addEventListener("abort", this.stop, { once: true });
  }

  private readonly stop = () => {
    if (this.ended) return;
    this.ended = true;
    this.signal.removeEventListener("abort", this.stop);
    this.lease.close();
    finishTransport(this.raw);
  };

  private check() {
    this.lease.assertActive();
    if (this.ended) throw new Error(CLOSE_ERROR);
    this.signal.throwIfAborted();
  }

  private async write(send: () => Promise<void>) {
    this.check();
    if (this.writing || this.providerClosing) throw new Error("Realtime inference send backpressure");
    this.writing = true;
    try {
      await awaitLease(this.signal, () => { this.check(); return send(); });
      this.check();
    } catch (error) {
      this.stop();
      throw error;
    } finally { this.writing = false; }
  }

  async send(input: RealtimeInput) {
    this.check();
    // Trusted callers can reuse buffers. Take one bounded snapshot before async dispatch.
    if (input.type === "text" && input.text.length <= 16_384) {
      const text = input.text;
      return this.write(() => this.raw.send({ type: "text", text }));
    }
    if (input.type === "audio" && input.pcm16le.byteLength <= 48_000) {
      const pcm16le = Uint8Array.from(input.pcm16le);
      return this.write(() => this.raw.send({ type: "audio", pcm16le }));
    }
    if (input.type === "frame" && input.bytes.byteLength <= 512 * 1024) {
      const bytes = Uint8Array.from(input.bytes);
      const mimeType = input.mimeType;
      return this.write(() => this.raw.send({ type: "frame", bytes, mimeType }));
    }
    throw new Error("Realtime inference input exceeds the Host limit");
  }

  async sendToolResponses(responses: readonly RealtimeToolResponse[]) {
    this.check();
    if (!this.capabilities.tools || !this.raw.sendToolResponses) throw new Error("Realtime tools are unavailable");
    if (responses.length > 16 || Buffer.byteLength(JSON.stringify(responses)) > 64 * 1024) {
      throw new Error("Realtime tool responses exceed the Host limit");
    }
    const snapshot = structuredClone(responses);
    return this.write(() => this.raw.sendToolResponses!(snapshot));
  }

  events(): AsyncIterableIterator<RealtimeEvent> {
    this.check();
    if (this.claimed) throw new Error("Realtime inference events already have a consumer");
    this.claimed = true;
    const source = this.raw.events()[Symbol.asyncIterator]();
    return {
      [Symbol.asyncIterator]() { return this; },
      next: async () => {
        if (this.ended) return { done: true, value: undefined };
        if (this.waiting) throw new Error("Only one realtime receive may be pending");
        this.waiting = true;
        try {
          this.check();
          const item = await awaitLease(this.signal, () => { this.check(); return source.next(); });
          this.check();
          if (item.done) { this.stop(); return { done: true, value: undefined }; }
          if (item.value.type === "go-away") this.providerClosing = true;
          if (item.value.type === "usage") this.reportProviderUsage(item.value.usage);
          return item;
        } catch (error) {
          const aborted = this.signal.aborted;
          this.stop();
          if (aborted) return { done: true, value: undefined };
          throw error;
        } finally { this.waiting = false; }
      },
      return: async () => {
        this.stop();
        void Promise.resolve().then(() => source.return?.()).catch(() => {});
        return { done: true, value: undefined };
      },
    };
  }

  private reportProviderUsage(receipt: RealtimeUsageObservation): void {
    // Gemini's metadata has no stable response ID or documented cumulative scope.
    // Pass it through as raw evidence; don't add it to an accounting checkpoint.
    if (this.provider !== "openai" || receipt.scope !== "response" ||
        !receipt.responseId || receipt.responseId.length > 256 ||
        this.seenResponses.has(receipt.responseId) || this.seenResponses.size >= MAX_RESPONSE_RECEIPTS) return;
    this.seenResponses.add(receipt.responseId);
    let changed = false;
    for (const [key, dimension] of OBSERVED_DIMENSIONS) {
      const value = receipt.counts[key];
      if (value === undefined || !Number.isSafeInteger(value) || value < 0) continue;
      const total = (this.tokenSums.get(dimension) ?? 0) + value;
      if (!Number.isSafeInteger(total)) continue;
      this.tokenSums.set(dimension, total);
      changed = true;
    }
    if (!changed) return;
    const measurements: UsageMeasurement[] = [...this.tokenSums].map(([dimension, value]) =>
      ({ unit: "tokens", dimension, value, source: "provider" }));
    // Provider per-response means observed partial sums, never session-terminal accounting.
    this.lease.reportUsage?.(measurements);
  }

  usage() { return this.lease.usage?.(); }

  async close() { this.stop(); }
}

export function registerHostRealtime(registry: CapabilityRegistry, runtime: NativeRuntime,
  route: ProviderRoute, profile: ModelProfile, approvedTools: readonly RealtimeToolDeclaration[] = []): void {
  const pinned = reviewedProfile(route, profile, Realtime.id);
  if (!runtime.supportsRealtimeProfile(pinned) || (pinned.providerId !== "google" && approvedTools.length > 0)) {
    throw new Error("Unsupported first-party realtime profile or tool configuration");
  }
  const tools = structuredClone(approvedTools);
  const approvedToolsJson = JSON.stringify(tools);
  registry.register(Realtime, route, ({ lease }) => ({
    async open(request, options) {
      checkOptions(options);
      const hostLease = dispositionLease(lease);
      hostLease.assertActive();
      const signal = options?.signal ? AbortSignal.any([lease.signal, options.signal]) : lease.signal;
      const configured = request.tools === undefined ? undefined : structuredClone(request.tools);
      if (Object.hasOwn(request, "modelId") || Object.hasOwn(request, "signal") ||
          (configured?.length && JSON.stringify(configured) !== approvedToolsJson)) {
        throw new Error("Realtime request cannot override the reviewed model or tools");
      }
      const instructions = request.instructions;
      let openingTransport: RealtimeSession | undefined;
      const cleanupOpen = () => {
        if (openingTransport) {
          finishTransport(openingTransport);
          openingTransport = undefined;
        }
      };
      signal.addEventListener("abort", cleanupOpen, { once: true });
      try {
        const raw = await awaitLease(signal, async () => {
          const opened = await runtime.openRealtimeSession(pinned, { instructions, signal, tools: configured });
          openingTransport = opened;
          if (signal.aborted) cleanupOpen();
          return opened;
        });
        hostLease.assertActive();
        // Transfer sole close ownership to the long-lived wrapper before yielding.
        openingTransport = undefined;
        return new GovernedRealtime(raw, hostLease, pinned.providerId, options?.signal);
      } catch (error) {
        cleanupOpen();
        throw error;
      } finally { signal.removeEventListener("abort", cleanupOpen); }
    },
  }));
}

export function registerHostDecision(registry: CapabilityRegistry, runtime: NativeRuntime,
  route: ProviderRoute, profile: ModelProfile): void {
  const pinned = reviewedProfile(route, profile, Decision.id);
  registry.register(Decision, route, ({ lease }) => ({
    async decide(request, options) {
      checkOptions(options);
      const hostLease = dispositionLease(lease);
      hostLease.assertActive();
      if (Object.hasOwn(request, "model")) throw new Error("Decision request cannot override the reviewed model");
      const signal = options?.signal ? AbortSignal.any([lease.signal, options.signal]) : lease.signal;
      const requestCopy = structuredClone(request);
      const started = performance.now();
      const result = await awaitLease(signal, () => runtime.decide(pinned, requestCopy, { signal }));
      hostLease.assertActive();
      hostLease.reportUsage?.([{
        unit: "milliseconds", dimension: "wall", value: performance.now() - started, source: "local_observation",
      }]);
      return result;
    },
  }));
}

export async function openRealtimeForCaller(boundary: InferenceCallerBoundary, caller: InferenceCaller,
  request: RealtimeRequest, options?: InferenceOptions): Promise<RealtimeInferenceSession> {
  const { session } = await boundary.openSession(caller, Realtime, (service) => service.open(request, options));
  return session;
}

export async function decideForCaller(boundary: InferenceCallerBoundary, caller: InferenceCaller,
  request: DecisionRequest, options?: InferenceOptions): Promise<DecisionResult> {
  const { session, lease } = await boundary.openSession(caller, Decision, async (service) => service.decide(request, options));
  // openSession guards before returning; only a received typed provider result can
  // settle. No usage is inferred from the decision, including on refusal.
  try {
    if (session.type !== "unknown" || session.reason !== "invalid_response") lease.settle();
  } finally { lease.close(); }
  return session;
}

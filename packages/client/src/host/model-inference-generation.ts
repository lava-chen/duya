import { performance } from "node:perf_hooks";
import type { ModelProfile, ModelRuntime, ModelCompleteResponse, ModelStreamDelta } from "@duya/ai";
import {
  awaitLease, Generation, type CapabilityRegistry, type GenerationEvent, type GenerationOutcome,
  type GenerationRequest, type GenerationService, type InferenceOptions, type ProviderRoute,
} from "@duya/ai/inference";
import type { InferenceCaller, InferenceCallerBoundary } from "./model-inference-caller.js";
import { inferenceGrant } from "./model-inference-host.js";

const MAX_DELTA_QUEUE = 256;
const MAX_BUFFER_BYTES = 256 * 1024;

function requestSnapshot(request: GenerationRequest): GenerationRequest {
  const value = structuredClone(request);
  if (!Array.isArray(value.messages) || Object.hasOwn(value, "providerOptions") ||
      !value.messages.every(message => message.content.every(block => block.type !== "blob_ref"))) {
    throw new Error("Generation v1 accepts typed messages without unresolved local attachments or raw provider options");
  }
  return value;
}

function validateOptions(options?: InferenceOptions) {
  if (options?.extension || options?.previousState) throw new Error("Unsupported Generation provider extension");
}

/** Compose only from trusted, reviewed profile settings. Existing adapters and complete semantics remain unchanged. */
export function registerHostGeneration(registry: CapabilityRegistry, runtime: ModelRuntime,
  route: ProviderRoute, profile: ModelProfile, fetchImpl?: typeof fetch): void {
  inferenceGrant(route);
  if (route.capabilityId !== Generation.id || route.accountId !== profile.accountId || route.profileId !== profile.id ||
      route.model.modelId !== profile.modelId || route.model.providerId !== profile.providerId ||
      route.endpoint !== profile.baseUrlOverride) {
    throw new Error("Generation profile does not match the reviewed route");
  }
  const provider = runtime.listProviders().find(entry => entry.id === route.model.providerId);
  if (!provider || (provider.id !== "openai-compatible" && new URL(provider.baseUrl).href !== route.endpoint)) {
    throw new Error("A first-party Generation route must use its registered endpoint");
  }
  // Registry is a trusted composition step. Do not allow subsequent profile changes to retarget a grant.
  const pinned = structuredClone(profile);
  registry.register(Generation, route, ({ route: reviewed, lease }): GenerationService => {
    if (!("assertActive" in lease) || typeof lease.assertActive !== "function") {
      throw new Error("Generation requires a guarded Host lease");
    }
    const active = () => (lease as import("./model-inference-host.js").HostInferenceLease).assertActive();
    const perform = async (request: GenerationRequest, signal: AbortSignal, onDelta?: (delta: ModelStreamDelta) => void) => {
      const start = performance.now();
      active();
      if (provider.id === "openai-compatible") {
        const account = (await awaitLease(signal, () => runtime.listReadyAccounts()))
          .find(entry => entry.accountId === reviewed.accountId && entry.providerId === reviewed.model.providerId);
        if (account?.endpointBaseUrl !== reviewed.endpoint || account.endpointOrigin !== new URL(reviewed.endpoint).origin) {
          throw new Error("Generation account no longer matches the reviewed endpoint");
        }
      }
      const guardedFetch: typeof fetch = (input, init) => {
        active();
        signal.throwIfAborted();
        return (fetchImpl ?? fetch)(input, init);
      };
      const result = await awaitLease(signal, () => runtime.complete(pinned, requestSnapshot(request), {
        signal, onDelta, fetchImpl: guardedFetch, requiredModelEndpoint: reviewed.endpoint,
      }));
      active();
      // Legacy adapters may use zero for unreported token fields; do not claim a provider receipt from that normalization.
      lease.reportUsage?.([{ unit: "milliseconds", dimension: "wall", value: performance.now() - start, source: "local_observation" }]);
      return result;
    };
    return {
      async generate(request, options) {
        validateOptions(options);
        const signal = options?.signal ? AbortSignal.any([lease.signal, options.signal]) : lease.signal;
        try { return { type: "result", result: await perform(request, signal) }; }
        catch (error) { if (signal.aborted) return { type: "cancelled" }; throw error; }
      },
      async *stream(request, options): AsyncIterable<GenerationEvent> {
        validateOptions(options);
        const operation = new AbortController();
        const signal = AbortSignal.any([lease.signal, operation.signal, ...(options?.signal ? [options.signal] : [])]);
        const pending: { delta: ModelStreamDelta; bytes: number }[] = [];
        let bytes = 0, wake: (() => void) | undefined, overflow = false;
        let done: { result: ModelCompleteResponse } | { error: unknown } | undefined;
        const notify = () => { wake?.(); wake = undefined; };
        const onDelta = (delta: ModelStreamDelta) => {
          if (signal.aborted) return;
          const size = Buffer.byteLength(JSON.stringify(delta));
          if (pending.length >= MAX_DELTA_QUEUE || bytes + size > MAX_BUFFER_BYTES) {
            overflow = true;
            operation.abort(new Error("Generation stream exceeded its bounded output queue"));
            return;
          }
          pending.push({ delta, bytes: size });
          bytes += size;
          notify();
        };
        signal.addEventListener("abort", notify);
        void perform(request, signal, onDelta).then(
          result => { done = { result }; notify(); },
          error => { done = { error }; notify(); },
        );
        try {
          for (;;) {
            if (overflow) throw new Error("Generation stream exceeded its bounded output queue");
            if (signal.aborted) { yield { type: "cancelled" }; return; }
            const next = pending.shift();
            if (next) {
              bytes -= next.bytes;
              yield { type: "delta", delta: next.delta };
              continue;
            }
            if (done) {
              if ("error" in done) throw done.error;
              yield { type: "result", result: done.result };
              return;
            }
            await new Promise<void>(resolve => { wake = resolve; });
          }
        } finally {
          pending.length = 0;
          operation.abort();
          signal.removeEventListener("abort", notify);
        }
      },
    };
  });
}

/** Trusted Host entry. Caller handle supplies the Actor and route; Generation request cannot override either. */
export async function generateForCaller(boundary: InferenceCallerBoundary, caller: InferenceCaller,
  request: GenerationRequest, options?: InferenceOptions): Promise<GenerationOutcome> {
  const { service, lease } = await boundary.open(caller, Generation);
  try {
    const result = await service.generate(request, options);
    if (result.type === "result") lease.settle();
    return result;
  } finally { lease.close(); }
}

export async function* streamForCaller(boundary: InferenceCallerBoundary, caller: InferenceCaller,
  request: GenerationRequest, options?: InferenceOptions): AsyncIterable<GenerationEvent> {
  const { service, lease } = await boundary.open(caller, Generation);
  try {
    for await (const event of service.stream(request, options)) {
      if (event.type !== "cancelled") lease.assertActive();
      if (event.type === "result") lease.settle();
      yield event;
    }
  } finally { lease.close(); }
}

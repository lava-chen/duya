import { randomUUID } from "node:crypto";
import {
  Action, awaitLease, type ActionObservation, type ActionPrediction, type ActionService, type ActionSession,
  type CapabilityRegistry, type InferenceOptions, type LeaseGuard, type ProviderRoute,
} from "@duya/ai/inference";
import type { InferenceCaller, InferenceCallerBoundary } from "./model-inference-caller.js";
import { inferenceGrant, type HostInferenceLease } from "./model-inference-host.js";

const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_FRAME_AGE_MS = 1500;
const MAX_STEPS = 128;
const MAX_FUTURE_MS = 100;
const MAX_EPISODES = 1024;
const OPEN_TIMEOUT_MS = 125_000;
const MAX_COORDINATE = 1_000_000;

/** Trusted prediction-side transport. close() must stop its local IO immediately, without replay. */
export interface HostActionProvider {
  predict(observation: ActionObservation, signal: AbortSignal): Promise<ActionPrediction>;
  close(): void;
}

/** Only the trusted Host installs this factory. It must use the pinned loopback route, never a caller URL. */
export type HostActionProviderFactory = (input: {
  readonly route: ProviderRoute;
  readonly episodeId: string;
  readonly instructions: string;
  readonly signal: AbortSignal;
}) => Promise<HostActionProvider>;

function checkedLease(lease: LeaseGuard): HostInferenceLease {
  if (!("assertActive" in lease) || typeof lease.assertActive !== "function" ||
      !("close" in lease) || typeof lease.close !== "function") {
    throw new Error("Action requires a guarded Host lease");
  }
  return lease as HostInferenceLease;
}

const fresh = (capturedAtMs: number) => {
  const age = Date.now() - capturedAtMs;
  return Number.isFinite(age) && age >= -MAX_FUTURE_MS && age <= MAX_FRAME_AGE_MS;
};
const validVector = (value: unknown): value is readonly number[] =>
  Array.isArray(value) && value.length === 5 &&
  Array.from(value).every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE);

function snapshotObservation(input: ActionObservation, lastFrame: number): ActionObservation {
  const { frameId, capturedAtMs, image, state } = input;
  if (!Number.isSafeInteger(frameId) || frameId < 1 || frameId <= lastFrame || !fresh(capturedAtMs)) {
    throw new Error("Action observation is stale or out of sequence");
  }
  if (!(image instanceof Uint8Array) || image.length < 4 || image.length > MAX_IMAGE_BYTES ||
      image[0] !== 255 || image[1] !== 216 || image.at(-2) !== 255 || image.at(-1) !== 217 ||
      !validVector(state)) {
    throw new Error("Action observation exceeds the JPEG or state limit");
  }
  return { frameId, capturedAtMs, image: Uint8Array.from(image), state: Array.from(state) };
}

function snapshotPrediction(prediction: ActionPrediction, episodeId: string, frameId: number): ActionPrediction | undefined {
  // Stale, duplicate and future observations can arrive from the provider. Never reinterpret them.
  if (prediction.episodeId !== episodeId || prediction.readFrameId !== frameId) return;
  if (prediction.state !== undefined || !Number.isSafeInteger(prediction.firstFrameId) ||
      prediction.firstFrameId <= frameId || prediction.firstFrameId - frameId > MAX_STEPS ||
      !Array.isArray(prediction.steps) || !prediction.steps.length || prediction.steps.length > MAX_STEPS ||
      !Array.from(prediction.steps).every(validVector)) {
    throw new Error("Action prediction exceeds the step limit");
  }
  return {
    episodeId, readFrameId: frameId, firstFrameId: prediction.firstFrameId,
    steps: prediction.steps.map(row => Array.from(row)),
  };
}

function closeProvider(provider?: HostActionProvider) {
  try { provider?.close(); } catch { /* Local fencing is not contingent on provider cleanup. */ }
}

interface Episode {
  readonly id: string;
  readonly abort: AbortController;
  provider?: HostActionProvider;
}
interface Slot {
  readonly capturedAtMs: number;
  readonly deadline: number;
  prediction?: ActionPrediction;
}

class GovernedActionSession implements ActionSession {
  private readonly signal: AbortSignal;
  private episode?: Episode;
  private slot?: Slot;
  private ended = false;
  private opening = false;
  private claimed = false;
  private receiving = false;
  private wake?: () => void;
  private failure?: Error;
  private episodeCount = 0;
  private lastFrame = 0;
  private submitted = 0;
  private steps = 0;
  private readonly started = performance.now();

  constructor(private readonly route: ProviderRoute, private readonly factory: HostActionProviderFactory,
    private readonly instructions: string, private readonly lease: HostInferenceLease, optionSignal?: AbortSignal) {
    this.signal = optionSignal ? AbortSignal.any([lease.signal, optionSignal]) : lease.signal;
    if (this.signal.aborted) this.stop();
    else this.signal.addEventListener("abort", this.stop, { once: true });
  }

  private discardEpisode() {
    const episode = this.episode;
    this.episode = undefined;
    this.slot = undefined;
    episode?.abort.abort(new Error("Action episode is closed"));
    closeProvider(episode?.provider);
    this.notify();
  }

  private notify() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private readonly stop = () => {
    if (this.ended) return;
    this.ended = true;
    this.signal.removeEventListener("abort", this.stop);
    this.discardEpisode();
    this.lease.close();
  };

  private check() {
    this.lease.assertActive();
    if (this.ended) throw new Error("Action session is closed");
    this.signal.throwIfAborted();
  }

  private report() {
    this.lease.reportUsage?.([
      { unit: "frames", dimension: "observations_dispatched", value: this.submitted, source: "local_observation" },
      { unit: "action_steps", dimension: "prediction_steps_delivered", value: this.steps, source: "local_observation" },
      { unit: "milliseconds", dimension: "wall", value: performance.now() - this.started, source: "local_observation" },
    ]);
  }

  async reset() {
    this.check();
    if (this.opening) throw new Error("Action episode is already opening");
    if (this.episodeCount >= MAX_EPISODES) { this.stop(); throw new Error("Action episode limit"); }
    this.opening = true;
    this.discardEpisode();
    const episode: Episode = { id: randomUUID(), abort: new AbortController() };
    this.episodeCount++;
    this.episode = episode;
    const signal = AbortSignal.any([this.signal, episode.abort.signal]);
    const openSignal = AbortSignal.any([signal, AbortSignal.timeout(OPEN_TIMEOUT_MS)]);
    try {
      await awaitLease(openSignal, async () => {
        this.check();
        const raw = await this.factory({ route: this.route, episodeId: episode.id, instructions: this.instructions, signal });
        if (openSignal.aborted || this.episode !== episode) { closeProvider(raw); openSignal.throwIfAborted(); return; }
        episode.provider = raw;
      });
      this.check();
    } catch {
      this.stop();
      throw new Error("Action episode could not open");
    } finally {
      this.opening = false;
    }
  }

  async submitObservation(input: ActionObservation, options?: { readonly signal?: AbortSignal }) {
    this.check();
    options?.signal?.throwIfAborted();
    const episode = this.episode;
    const provider = episode?.provider;
    if (this.slot?.prediction && this.expired(this.slot)) this.slot = undefined;
    if (this.opening || !episode || !provider || this.slot) throw new Error("Action prediction backpressure");
    const observation = snapshotObservation(input, this.lastFrame);
    this.lastFrame = observation.frameId;
    const slot: Slot = { capturedAtMs: observation.capturedAtMs, deadline: performance.now() + MAX_FRAME_AGE_MS -
      Math.max(0, Date.now() - observation.capturedAtMs) };
    this.slot = slot;
    const signal = AbortSignal.any([this.signal, episode.abort.signal,
      AbortSignal.timeout(Math.max(1, Math.ceil(slot.deadline - performance.now()))), ...(options?.signal ? [options.signal] : [])]);
    // At most one outstanding provider request and one result slot. Cancellation after send
    // stops this episode because upstream compute may already have started.
    void awaitLease(signal, () => {
      this.check();
      if (this.slot !== slot || this.episode !== episode || this.expired(slot)) {
        throw new Error("Action observation became stale before dispatch");
      }
      this.submitted++;
      this.report();
      return provider.predict(observation, signal);
    }).then(result => {
      this.check();
      if (this.slot !== slot || this.episode !== episode) return;
      const item = !this.expired(slot)
        ? snapshotPrediction(result, episode.id, observation.frameId) : undefined;
      if (item) slot.prediction = item;
      else this.slot = undefined;
      this.notify();
    }).catch(() => {
      if (this.ended || this.episode !== episode || this.slot !== slot) return;
      this.failure = new Error("Action prediction transport failed or timed out");
      this.stop();
    });
  }

  private expired(slot: Slot) {
    return performance.now() >= slot.deadline || !fresh(slot.capturedAtMs);
  }

  results(): AsyncIterableIterator<ActionPrediction> {
    if (this.claimed) throw new Error("Action predictions already have a consumer");
    this.claimed = true;
    return {
      [Symbol.asyncIterator]() { return this; },
      next: async () => {
        if (this.receiving) throw new Error("Only one Action receive may be pending");
        this.receiving = true;
        try {
          for (;;) {
            if (this.failure) { const error = this.failure; this.failure = undefined; throw error; }
            if (this.ended) return { done: true, value: undefined };
            this.check();
            const slot = this.slot;
            if (slot?.prediction) {
              this.slot = undefined;
              if (this.expired(slot) || slot.prediction.episodeId !== this.episode?.id) continue;
              this.steps += slot.prediction.steps.length;
              this.report();
              this.check();
              return { done: false, value: slot.prediction };
            }
            await new Promise<void>(resolve => { this.wake = resolve; });
          }
        } finally { this.receiving = false; }
      },
      return: async () => { this.stop(); return { done: true, value: undefined }; },
    };
  }

  // Accounting is local only. There is no provider session receipt with which to settle the lease.
  usage() { return this.lease.usage?.(); }
  async close() { this.stop(); }
}

/** Register one reviewed local Dexter route. This function never registers execution or capture authority. */
export function registerHostAction(registry: CapabilityRegistry, route: ProviderRoute,
  openProvider: HostActionProviderFactory): void {
  inferenceGrant(route);
  const endpoint = new URL(route.endpoint);
  if (route.capabilityId !== Action.id || route.model.providerId !== "dexter" ||
      endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      endpoint.pathname !== "/ws" || !endpoint.port) {
    throw new Error("Action v1 requires the reviewed Dexter numeric-loopback HTTP endpoint");
  }
  registry.register(Action, route, ({ route: reviewed, lease }): ActionService => {
    const hostLease = checkedLease(lease);
    let opened = false;
    return {
      async open(request, options) {
        hostLease.assertActive();
        if (opened || options?.extension !== undefined || options?.previousState !== undefined ||
            Object.keys(request).some(key => key !== "instructions") || typeof request.instructions !== "string" ||
            !request.instructions.trim() || Buffer.byteLength(request.instructions) > 4096) {
          throw new Error("Unsupported, duplicate or invalid Action open request");
        }
        opened = true;
        const session = new GovernedActionSession(reviewed, openProvider, request.instructions, hostLease, options?.signal);
        try { await session.reset(); return session; }
        catch (error) { await session.close(); throw error; }
      },
    };
  });
}

export async function openActionForCaller(boundary: InferenceCallerBoundary, caller: InferenceCaller,
  request: { readonly instructions: string }, options?: InferenceOptions): Promise<ActionSession> {
  const { session } = await boundary.openSession(caller, Action, service => service.open(request, options));
  return session;
}

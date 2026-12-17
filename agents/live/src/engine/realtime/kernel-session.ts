import type { GenerationRequest } from "@duya/ai/inference";
import type { RealtimeSession, RealtimeSessionEvents } from "./types.js";
import {
  createHostLiveSessionCoordinator, LiveSessionCoordinator,
  type HostLiveSessionCoordinatorOptions, type LiveSessionCoordinatorOptions,
} from "../actor.js";
import { createKernelGenerationPort, createKernelRealtimePort } from "./kernel-model.js";

type Shared = Omit<LiveSessionCoordinatorOptions, "createRealtimeSession" | "observeOnly" | "scope">;
type Duplex = Pick<HostLiveSessionCoordinatorOptions, "asynchronousTools" | "instructions"> & (
  { readonly interaction: "observe" } |
  { readonly interaction: "control"; readonly scope: NonNullable<LiveSessionCoordinatorOptions["scope"]> }
);
export type KernelLiveOptions = Shared & (
  { readonly mode: "standard"; readonly generationResource: string } |
  (Duplex & { readonly mode: "realtime"; readonly realtimeResource: string }) |
  (Duplex & { readonly mode: "hybrid"; readonly realtimeResource: string; readonly generationResource: string })
);

class StandardTurnSession implements RealtimeSession {
  private readonly controller = new AbortController();
  private active = false;
  private busy = false;

  constructor(private readonly port: ReturnType<typeof createKernelGenerationPort>,
    private readonly events: RealtimeSessionEvents) {}

  async connect() { this.controller.signal.throwIfAborted(); this.active = true; }
  sendAudioChunk() {} // Standard is explicitly text/turn-based. The factory never turns on audio.
  sendToolResponse() {} // Standard Generation does not expose executable desktop tools.

  sendVideoFrame() {} // The governed Generation ingress is text-only in this version.

  sendText(text: string) {
    if (!this.active || !text.trim()) return;
    if (this.busy) {
      this.events.onError?.(new Error("A Standard model turn is already running"));
      return;
    }
    const signal = this.controller.signal;
    this.busy = true;
    void this.port.generate({ messages: [{ role: "user", content: [{ type: "text", text }] }], maxTokens: 512 }, signal)
      .then(outcome => {
        if (!this.active || signal.aborted || outcome.type === "cancelled") return;
        for (const block of outcome.result.content) {
          if (block.type === "text") this.events.onTextDelta?.(block.text);
        }
        this.events.onTurnComplete?.();
      })
      .catch(error => { if (!signal.aborted) this.events.onError?.(error instanceof Error ? error : new Error("Standard turn failed")); })
      .finally(() => { this.busy = false; });
  }

  async close() {
    this.active = false;
    this.controller.abort();
  }
}

/** Three explicit compositions of the same coordinator, not three desktop control loops. */
export function createKernelLiveSession(options: KernelLiveOptions) {
  if (options.mode === "standard") {
    const port = createKernelGenerationPort(options.conn, options.generationResource);
    const coordinator = new LiveSessionCoordinator({
      ...options, audio: undefined, observeOnly: true,
      createRealtimeSession: events => new StandardTurnSession(port, events),
    });
    return { mode: options.mode, coordinator };
  }

  if (options.mode === "hybrid" && options.generationResource === options.realtimeResource) {
    throw new Error("Hybrid requires independently authorized Generation and Realtime resources");
  }
  const host = createKernelRealtimePort(options.conn, options.realtimeResource);
  const coordinator = createHostLiveSessionCoordinator(options.interaction === "observe"
    ? { ...options, host, mode: "observe" }
    : { ...options, host, mode: "control", scope: options.scope });
  if (options.mode === "realtime") return { mode: options.mode, coordinator };

  const port = createKernelGenerationPort(options.conn, options.generationResource);
  return {
    mode: options.mode, coordinator,
    // The planner can suggest a next step, never apply input. A stale goal may not consume its output.
    async generatePlan(request: GenerationRequest, signal?: AbortSignal) {
      const version = coordinator.currentGoalVersion;
      const outcome = await port.generate(request, signal);
      if (version !== coordinator.currentGoalVersion) return { type: "cancelled" } as const;
      return outcome;
    },
  };
}

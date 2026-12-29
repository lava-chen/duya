import { randomUUID } from "node:crypto";
import {
  connectHarness,
  type HarnessConnection,
} from "@duya-ai/harness-sdk";
import type {
  ChannelMessage,
  JsonValue,
} from "@duya-ai/protocol";
import {
  DisplaySwitchResultSchema,
  MotorExecutionResultSchema,
  SessionLeaseViewSchema,
  WorldStateSnapshotSchema,
  type ActionNackEvent,
  type ExecutionFence,
  type FrameDeltaEvent,
  type HudUpdateArgs,
  type PreemptionEvent,
  type SessionLeaseView,
  type SessionScope,
  type UiTreeDiff,
  type WorldStateSnapshot,
} from "../protocol/index.js";
import { UiTreeState } from "../execution/ui-tree-state.js";
import { AudioCaptureController } from "./audio/index.js";
import { DataChannelClient } from "./data-channel-client.js";
import {
  NonBlockingToolQueue,
  matchLocalReflex,
  routeRealtimeToolCall,
} from "./decider/index.js";
import { HostProviderRealtimeSession, type HostProviderBridgeOptions } from "./realtime/host-provider.js";
import type {
  RealtimeSession,
  RealtimeSessionEvents,
  RealtimeToolCall,
} from "./realtime/types.js";
import {
  createInitialControlState,
  type LiveControlState,
} from "./state.js";
import { LiveTelemetryLogger } from "./telemetry.js";

export interface LiveHarnessLoopOptions {
  readonly receiveTimeoutMs?: number;
}

function mutationOutcomeUncertain(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "CANCELLED" || code === "EFFECT_UNKNOWN" || code === "DRIVER_TIMEOUT";
}

/**
 * Turn-based & steer-aware Kernel actor loop (preserved for Phase 1 compatibility &
 * explicit park() lifecycle).
 */
export class LiveHarnessLoop {
  private readonly conn: HarnessConnection;
  private mutationsLocked = false;
  private readonly receiveTimeoutMs: number;
  private cpSeq = 0;
  private controlState: LiveControlState = createInitialControlState();
  private readonly inflightControllers = new Set<AbortController>();
  private queuedMessages: ChannelMessage[] = [];

  constructor(conn: HarnessConnection, options: LiveHarnessLoopOptions = {}) {
    this.conn = conn;
    this.receiveTimeoutMs = options.receiveTimeoutMs ?? 30_000;
  }

  get currentControlState(): LiveControlState {
    return this.controlState;
  }

  get currentCheckpointSeq(): number {
    return this.cpSeq;
  }

  async initialize(): Promise<void> {
    const boot = await this.conn.bootstrap();
    this.cpSeq = boot.checkpoint?.cp_seq ?? 0;
    if (
      boot.checkpoint?.control_state &&
      typeof boot.checkpoint.control_state === "object" &&
      !Array.isArray(boot.checkpoint.control_state)
    ) {
      this.controlState = {
        ...createInitialControlState(),
        ...(boot.checkpoint.control_state as Partial<LiveControlState>),
      };
    }

    // A new observation cannot prove what an earlier OS input did.
    this.mutationsLocked ||= boot.unresolved_effects.some((effect) => effect.status === "UNKNOWN");
  }

  async observeReadOnly(includeUiTree = true): Promise<WorldStateSnapshot> {
    const reply = await this.conn.invoke(
      "/ext/desktop/observe",
      "snapshot",
      {
        include_ui_tree: includeUiTree,
        include_jpeg_base64: false,
      },
      // Snapshots are read-only but not fast-path: the Kernel requires a key.
      // Each new observation needs fresh pixels rather than a prior ledger reply.
      { sideEffect: false, idempotencyKey: `live.observe.${randomUUID()}` },
    );
    const parsed = WorldStateSnapshotSchema.parse(reply.output);
    this.controlState = {
      ...this.controlState,
      lastFrameSeq: parsed.frame_seq,
      lastObservedAtMs: Date.now(),
    };
    return parsed;
  }

  async invokeGuarded(
    resource: string,
    action: string,
    args: JsonValue,
    idempotencyKey: string,
  ): Promise<Awaited<ReturnType<HarnessConnection["invoke"]>>> {
    if (this.mutationsLocked) throw new Error("Desktop effects require review; mutations are disabled");
    const controller = new AbortController();
    this.inflightControllers.add(controller);
    try {
      return await this.conn.invoke(resource, action, args, {
        signal: controller.signal,
        idempotencyKey,
        sideEffect: true,
      });
    } catch (error) {
      if (mutationOutcomeUncertain(error)) this.mutationsLocked = true;
      throw error;
    } finally {
      this.inflightControllers.delete(controller);
    }
  }

  async drainSteerAndPreempt(): Promise<ChannelMessage[]> {
    const steers = await this.conn.pollSteer({ limit: 32 });
    if (steers.length === 0) return [];

    if (this.inflightControllers.size) this.mutationsLocked = true;
    for (const controller of this.inflightControllers) {
      controller.abort("steer_preempt");
    }
    this.inflightControllers.clear();

    const ackedSeqs = steers.map((msg) => msg.seq);
    this.controlState = {
      ...this.controlState,
      goalVersion: this.controlState.goalVersion + 1,
    };
    const commitRes = await this.conn.commit({
      expectedCheckpointSeq: this.cpSeq,
      controlState: this.controlState as unknown as JsonValue,
      ackedSeqs,
    });
    this.cpSeq = commitRes.cp_seq;
    return steers;
  }

  async stepOrPark(onMessage?: (msg: ChannelMessage) => Promise<void>): Promise<boolean> {
    await this.drainSteerAndPreempt();

    const nextMsg =
      this.queuedMessages.shift() ??
      (await this.conn.receive({ timeoutMs: this.receiveTimeoutMs }));

    if (!nextMsg) {
      const parkRes = await this.conn.park({
        expectedCheckpointSeq: this.cpSeq,
        controlState: this.controlState as unknown as JsonValue,
        ackedSeqs: [],
        reason: "idle",
      });
      this.cpSeq = parkRes.cp_seq;
      if (parkRes.parked) {
        return true;
      }
      if (Array.isArray(parkRes.next_messages) && parkRes.next_messages.length > 0) {
        this.queuedMessages.push(...parkRes.next_messages);
      }
      return false;
    }

    if (onMessage) {
      await onMessage(nextMsg);
    }
    await this.drainSteerAndPreempt();

    const commitRes = await this.conn.commit({
      expectedCheckpointSeq: this.cpSeq,
      controlState: this.controlState as unknown as JsonValue,
      ackedSeqs: [nextMsg.seq],
    });
    this.cpSeq = commitRes.cp_seq;
    return false;
  }

  async runUntilParked(onMessage?: (msg: ChannelMessage) => Promise<void>): Promise<void> {
    await this.initialize();
    while (true) {
      const parked = await this.stepOrPark(onMessage);
      if (parked) break;
    }
  }
}

export interface LiveSessionCoordinatorOptions {
  readonly conn: HarnessConnection;
  readonly createRealtimeSession: (events: RealtimeSessionEvents) => RealtimeSession;
  /** Defaults to legacy control; trusted Host factory always sets this explicitly. */
  readonly observeOnly?: boolean;
  readonly output?: Pick<RealtimeSessionEvents, "onTextDelta" | "onAudioDelta" | "onInterrupted" | "onError">;
  readonly scope?: SessionScope;
  readonly audio?: AudioCaptureController;
  readonly dataChannelFactory?: (opts: {
    socketPath: string;
    sessionId: string;
    streamToken: string;
    onFrameDelta: (delta: FrameDeltaEvent) => void;
    onUiTreeDelta?: (diff: UiTreeDiff) => void;
    onActionNack?: (event: ActionNackEvent) => void;
    onPreemption: (event: PreemptionEvent) => void;
  }) => DataChannelClient;
  readonly telemetry?: LiveTelemetryLogger;
}

interface InflightInvocation {
  readonly controller: AbortController;
  readonly idempotencyKey: string;
  readonly call: RealtimeToolCall;
}

/**
 * Full-duplex Phase 2 Live Session Coordinator:
 * - Keeps Kernel actor ACTIVE while Live session runs.
 * - Connects authorized perception Data Channel (`FrameDelta` -> Realtime video,
 *   `PreemptionEvent` -> immediate abort signal and control revocation).
 * - Streams continuous audio chunks to `RealtimeSession`.
 * - Renders Text-to-Ink responses onto `/ext/desktop/hud`.
 * - Executes `NON_BLOCKING` tools and preserves uncertain effects for review.
 */
export class LiveSessionCoordinator {
  private readonly conn: HarnessConnection;
  private readonly scope: SessionScope;
  private readonly telemetry: LiveTelemetryLogger;
  private readonly toolQueue = new NonBlockingToolQueue();
  private readonly inflight = new Map<string, InflightInvocation>();
  private readonly createRealtimeSession: (events: RealtimeSessionEvents) => RealtimeSession;
  private readonly dataChannelFactory?: LiveSessionCoordinatorOptions["dataChannelFactory"];
  private readonly audio?: AudioCaptureController;
  private readonly observeOnly: boolean;
  private readonly output?: LiveSessionCoordinatorOptions["output"];

  private realtime: RealtimeSession | null = null;
  private dataChannel: DataChannelClient | null = null;
  private lease: SessionLeaseView | null = null;
  private latestSnapshot: WorldStateSnapshot | undefined;
  private uiTreeState = new UiTreeState();
  private displayGen = 1;
  private inkBuffer = "";
  private active = false;
  private ready = false;
  private starting = false;
  private writeLocked = false;
  private turnStartMs = 0;

  constructor(options: LiveSessionCoordinatorOptions) {
    this.conn = options.conn;
    this.createRealtimeSession = options.createRealtimeSession;
    this.scope = options.scope ?? {
      allowed_app_ids: [],
      allowed_regions: [{ x: 0, y: 0, w: 3840, h: 2160 }],
      allow_unverified_targets: true,
    };
    this.dataChannelFactory = options.dataChannelFactory;
    this.audio = options.audio;
    this.observeOnly = options.observeOnly ?? false;
    this.output = options.output;
    this.telemetry = options.telemetry ?? new LiveTelemetryLogger();
  }

  get currentLease(): SessionLeaseView | null {
    return this.lease;
  }

  get currentGoalVersion(): number {
    return this.toolQueue.goalVersion;
  }

  get currentDisplayGen(): number {
    return this.displayGen;
  }

  get currentUiTreeState(): UiTreeState {
    return this.uiTreeState;
  }

  async start(): Promise<void> {
    if (this.active || this.starting) return;
    if (this.writeLocked) throw new Error("Desktop effects require review; start a new reviewed session");
    this.starting = true;
    const generation = this.toolQueue.goalVersion;
    const current = () => generation === this.toolQueue.goalVersion;
    try {
      const boot = await this.conn.bootstrap();
      if (!current()) return;
      if (!this.observeOnly && boot.unresolved_effects.some((effect) => effect.status === "UNKNOWN")) {
        this.writeLocked = true;
        throw new Error("Unresolved desktop effects require review; no control lease was acquired");
      }
      this.active = true;

      this.realtime = this.createRealtimeSession({
        onTextDelta: (delta) => {
          if (!current() || !this.active) return;
          if (this.turnStartMs > 0) {
            this.telemetry.record({
              event: "realtime_ttft",
              session_id: this.lease?.session_id,
              t_realtime_ttft_ms: Date.now() - this.turnStartMs,
            });
            this.turnStartMs = 0;
          }
          this.output?.onTextDelta?.(delta);
          this.inkBuffer = (this.inkBuffer + delta).slice(-4000);
          if (!this.observeOnly) void this.renderInkBubble(this.inkBuffer, "listening");
        },
        onAudioDelta: (pcm, contentType) => {
          if (current() && this.active) this.output?.onAudioDelta?.(pcm, contentType);
        },
        onToolCall: (calls) => {
          if (!current() || !this.active) return;
          for (const call of calls) {
            this.dispatchToolCall(call);
          }
        },
        onToolCallCancellation: (ids) => {
          if (!current() || !this.active) return;
          void this.handleVoicePreempt(`tool_cancellation:${ids.join(",")}`);
        },
        onInterrupted: () => {
          if (!current() || !this.active) return;
          try {
            this.inkBuffer = "";
            this.output?.onInterrupted?.();
          } finally {
            if (!this.observeOnly) void this.handleVoicePreempt("voice_barge_in");
          }
        },
        onTurnComplete: () => {
          if (!current() || !this.active) return;
          this.inkBuffer = "";
        },
        onError: (err) => {
          if (!current() || !this.active) return;
          this.telemetry.record({
            event: "realtime_error",
            session_id: this.lease?.session_id,
            detail: err.message,
          });
          try { this.output?.onError?.(err); }
          finally { void this.stop(); }
        },
      });
      await this.realtime.connect();
      if (!current()) return;

      let lease: SessionLeaseView | null = null;
      if (!this.observeOnly) {
        const result = await this.conn.invoke(
          "/ext/desktop/session", "acquire",
          { ttl_ms: 60_000, scope: this.scope as unknown as JsonValue },
          { idempotencyKey: `acq_${randomUUID()}`, sideEffect: true },
        );
        lease = SessionLeaseViewSchema.parse(result.output);
        if (!current()) {
          await this.releaseLease(lease).catch(() => {});
          return;
        }
        this.lease = lease;
        this.displayGen = lease.display_gen;
      }

      if (lease?.perception_socket_path) {
        const dcOpts = {
          socketPath: lease.perception_socket_path,
          sessionId: lease.session_id,
          streamToken: lease.stream_token,
          onFrameDelta: (delta: FrameDeltaEvent) => {
            if (!current() || !this.active) return;
            if (delta.display_gen !== undefined) {
              this.displayGen = delta.display_gen;
            }
            this.telemetry.record({
              event: "frame_delta",
              session_id: this.lease?.session_id,
              t_capture_us: delta.captured_at_us,
            });
            this.latestSnapshot = {
              frame_seq: delta.frame_seq,
              captured_at_us: delta.captured_at_us,
              ui_epoch: this.uiTreeState.epoch,
              displays: [
                {
                  display_id: delta.geometry?.display_id ?? "primary",
                  origin_logical_xy: delta.geometry?.origin_logical_xy ?? [0, 0],
                  logical_size: delta.logical_size,
                  physical_size: delta.geometry?.capture_size ?? delta.logical_size,
                  scale_factor: delta.scale_factor,
                  primary: true,
                },
              ],
              capabilities: {
                can_capture_screen: true,
                can_read_ui_tree: this.uiTreeState.nodes.length > 0,
                can_read_global_cursor: Boolean(delta.cursor_logical_xy),
                can_monitor_physical_input: true,
                can_position_overlay: true,
                coordinate_space: "stream_relative",
              },
              active_app_id: delta.active_app_id ?? this.uiTreeState.appId,
              active_window_title: this.uiTreeState.windowTitle,
              cursor_logical_xy: delta.cursor_logical_xy,
              frame_diff_hash: 0,
              elements: [...this.uiTreeState.nodes],
              display_gen: this.displayGen,
              ...(delta.stitch_layout ? { stitch_layout: delta.stitch_layout } : {}),
            };
            this.realtime?.sendVideoFrame(delta.jpeg_base64);
          },
          onUiTreeDelta: (diff: UiTreeDiff) => {
            if (!current() || !this.active) return;
            const applied = this.uiTreeState.applyDiff(diff);
            if (!applied) {
              this.telemetry.record({
                event: "ui_tree_resync_required",
                session_id: this.lease?.session_id,
                detail: `base=${diff.base_ui_epoch},local=${this.uiTreeState.epoch}`,
              });
              return;
            }
            if (this.latestSnapshot) {
              this.latestSnapshot = {
                ...this.latestSnapshot,
                ui_epoch: this.uiTreeState.epoch,
                active_app_id: this.uiTreeState.appId ?? this.latestSnapshot.active_app_id,
                active_window_title:
                  this.uiTreeState.windowTitle ?? this.latestSnapshot.active_window_title,
                capabilities: {
                  ...this.latestSnapshot.capabilities,
                  can_read_ui_tree: true,
                },
                elements: [...this.uiTreeState.nodes],
              };
            }
          },
          onActionNack: (ev: ActionNackEvent) => {
            if (!current() || !this.active) return;
            this.telemetry.record({
              event: "action_nack",
              session_id: ev.session_id,
              detail: `${ev.reason} (abort_gen=${ev.abort_gen}, display_gen=${ev.display_gen}, discarded=${ev.discarded_stream_ids.length})`,
            });
            void this.requestControlStop(`nack:${ev.reason}`);
          },
          onPreemption: (ev: PreemptionEvent) => {
            if (!current() || !this.active) return;
            void this.handlePhysicalPreempt(ev);
          },
        };
        this.dataChannel = this.dataChannelFactory
          ? this.dataChannelFactory(dcOpts)
          : new DataChannelClient(dcOpts);
        await this.dataChannel.connect();
        if (!current()) return;
      }

      this.ready = true;
      this.audio?.start();
      await this.renderHudStatus("listening", "Live ready");
    } catch (error) {
      if (current()) await this.stop();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  /** Trusted Host supplies only previously authorized media; this does not acquire capture permissions. */
  sendAudioChunk(pcm16Base64: string): void {
    if (this.ready) this.realtime?.sendAudioChunk(pcm16Base64);
  }

  sendVideoFrame(jpegBase64: string): void {
    if (this.ready) this.realtime?.sendVideoFrame(jpegBase64);
  }

  sendUserText(text: string): void {
    const reflex = matchLocalReflex(text);
    if (reflex?.kind === "preempt_stop") {
      void this.handleVoicePreempt("local_reflex_stop");
      return;
    }
    if (reflex?.kind === "clear_ink") {
      void this.clearHud();
      return;
    }
    if (!this.ready) return;
    this.turnStartMs = Date.now();
    this.realtime?.sendText(text);
  }

  private dispatchToolCall(call: RealtimeToolCall): void {
    if (!this.active || this.observeOnly) return;
    const goalVersion = this.toolQueue.goalVersion;
    const lease = this.lease;
    if (!this.ready || this.writeLocked || !lease) {
      this.reportWriteBlocked(call);
      return;
    }

    const fence: ExecutionFence = {
      session_id: lease.session_id,
      expected_control_gen: lease.control_gen,
      expected_display_gen: this.displayGen,
      ...(this.latestSnapshot
        ? { source_frame_captured_at_us: Math.round(this.latestSnapshot.captured_at_us) }
        : {}),
      model_dispatched_at_us: Date.now() * 1000,
      advisory_goal_version: goalVersion,
    };

    const mapped = routeRealtimeToolCall({
      call,
      fence,
      scope: this.scope,
      latestSnapshot: this.latestSnapshot,
    });

    void this.toolQueue.enqueue(goalVersion, async () => {
      if (!this.active) return;
      if (this.writeLocked) {
        this.reportWriteBlocked(call);
        return;
      }
      const controller = new AbortController();
      const idempotencyKey = `live_${call.id}_${randomUUID()}`;
      this.inflight.set(idempotencyKey, { controller, idempotencyKey, call });

      const t0 = Date.now();
      try {
        const reply = await this.conn.invoke(
          mapped.resource,
          mapped.action,
          mapped.args,
          {
            signal: controller.signal,
            idempotencyKey,
            sideEffect: mapped.sideEffect,
            onTrap: "wait",
          },
        );
        if (goalVersion !== this.toolQueue.goalVersion || !this.active) return;
        this.telemetry.record({
          event: "tool_settled",
          session_id: lease.session_id,
          goal_version: goalVersion,
          t_kernel_ipc_ms: Date.now() - t0,
        });

        if (mapped.resource === "/ext/desktop/display" && mapped.action === "switch") {
          const parsedSwitch = DisplaySwitchResultSchema.safeParse(reply.output);
          if (parsedSwitch.success) {
            this.displayGen = parsedSwitch.data.display_gen;
          }
        }

        const parsedMotor = MotorExecutionResultSchema.safeParse(reply.output);
        if (parsedMotor.success && parsedMotor.data.telemetry) {
          const timing = parsedMotor.data.telemetry;
          this.telemetry.record({
            event: "motor_timing_breakdown",
            session_id: lease.session_id,
            goal_version: goalVersion,
            t_capture_us: timing.source_frame_captured_at_us,
            t_eis_emit_ms: timing.input_emit_us / 1000,
            detail: `total_us=${timing.total_us},fence_us=${timing.fence_check_us},safety_us=${timing.safety_eval_us},motion_us=${timing.motion_plan_us},emit_us=${timing.input_emit_us},verify_us=${timing.predicate_verify_us}`,
          });
        }
        if (
          parsedMotor.success &&
          parsedMotor.data.outcome === "escalate_sensitive_required"
        ) {
          this.realtime?.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response: {
                status: "escalated_sensitive",
                reason: parsedMotor.data.reason ?? "Requires desktop_sensitive_action",
              },
              scheduling: "INTERRUPT",
            },
          ]);
          return;
        }
        if (
          parsedMotor.success &&
          parsedMotor.data.outcome === "stale_display_fence"
        ) {
          this.realtime?.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response: {
                ok: false,
                status: "stale_display_fence",
                reason:
                  parsedMotor.data.reason ??
                  "Display geometry or active monitor changed. Re-observe the current frame before issuing coordinates; do not retry stale coordinates.",
              },
              scheduling: "INTERRUPT",
            },
          ]);
          return;
        }

        const scheduling = mapped.resource === "/ext/desktop/hud" ? "SILENT" : "WHEN_IDLE";
        this.realtime?.sendToolResponse([
          {
            id: call.id,
            name: call.name,
            response: { ok: true, output: reply.output ?? null },
            scheduling,
          },
        ]);
      } catch (err) {
        if (goalVersion !== this.toolQueue.goalVersion || !this.active) return;
        if (mutationOutcomeUncertain(err)) {
          this.writeLocked = true;
          this.latestSnapshot = undefined;
          try { this.reportWriteBlocked(call); }
          finally { await this.stop(); }
          return;
        }
        this.realtime?.sendToolResponse([
          {
            id: call.id,
            name: call.name,
            response: {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            scheduling: "INTERRUPT",
          },
        ]);
      } finally {
        this.inflight.delete(idempotencyKey);
      }
    });
  }

  private reportWriteBlocked(call: RealtimeToolCall): void {
    this.realtime?.sendToolResponse([{
      id: call.id,
      name: call.name,
      response: {
        ok: false,
        status: "desktop_control_locked",
        reason: "Desktop control is locked. Do not retry. A dispatched action may have taken effect; review before starting a new session.",
      },
      scheduling: "INTERRUPT",
    }]);
  }

  async handleVoicePreempt(reason: string): Promise<void> {
    await this.requestControlStop(reason);
  }

  async handlePhysicalPreempt(ev: PreemptionEvent): Promise<void> {
    await this.requestControlStop(`physical:${ev.reason}`);
  }

  private async requestControlStop(reason: string): Promise<void> {
    if (!this.active || this.writeLocked) return;
    const started = performance.now();
    this.writeLocked = true;
    this.toolQueue.bumpGoalVersion();
    this.latestSnapshot = undefined;
    this.inkBuffer = "";

    const aborted = [...this.inflight.values()];
    for (const item of aborted) item.controller.abort(reason);
    this.telemetry.record({
      event: "preempt_abort_signaled",
      session_id: this.lease?.session_id,
      goal_version: this.toolQueue.goalVersion,
      t_preempt_dispatch_to_abort_signal_ms: performance.now() - started,
      detail: reason,
    });

    try {
      for (const item of aborted) this.reportWriteBlocked(item.call);
    } finally {
      // Closing the session releases its control lease. Neither signal nor release
      // acknowledges the final effect of any input already emitted.
      await this.stop();
    }
  }

  private async renderInkBubble(
    text: string,
    badge: HudUpdateArgs["badge"],
  ): Promise<void> {
    if (!this.lease || !text.trim()) return;
    try {
      await this.conn.invoke(
        "/ext/desktop/hud",
        "update",
        {
          session_id: this.lease.session_id,
          badge,
          ink_text: text.slice(-400),
          ttl_ms: 5000,
        } satisfies HudUpdateArgs as unknown as JsonValue,
        { idempotencyKey: `hud_ink_${randomUUID()}`, sideEffect: true },
      );
    } catch {
      // HUD failure is non-fatal.
    }
  }

  private async renderHudStatus(
    badge: HudUpdateArgs["badge"],
    detail: string,
  ): Promise<void> {
    if (!this.lease) return;
    try {
      await this.conn.invoke(
        "/ext/desktop/hud",
        "update",
        {
          session_id: this.lease.session_id,
          badge,
          detail,
        } satisfies HudUpdateArgs as unknown as JsonValue,
        { idempotencyKey: `hud_status_${randomUUID()}`, sideEffect: true },
      );
    } catch {
      // Non-fatal.
    }
  }

  private async clearHud(): Promise<void> {
    if (!this.lease) return;
    try {
      await this.conn.invoke(
        "/ext/desktop/hud",
        "clear",
        { session_id: this.lease.session_id },
        { idempotencyKey: `hud_clear_${randomUUID()}`, sideEffect: true },
      );
    } catch {
      // Non-fatal.
    }
  }

  private async releaseLease(lease: SessionLeaseView): Promise<void> {
    await this.conn.invoke("/ext/desktop/session", "release", { session_id: lease.session_id },
      { idempotencyKey: `rel_${randomUUID()}`, sideEffect: true });
  }

  async stop(): Promise<void> {
    this.ready = false;
    this.active = false;
    this.toolQueue.bumpGoalVersion();
    if (this.inflight.size) this.writeLocked = true;
    for (const { controller } of this.inflight.values()) controller.abort("desktop_control_stopped");
    this.inflight.clear();
    const lease = this.lease;
    const channel = this.dataChannel;
    const realtime = this.realtime;
    this.lease = null;
    this.dataChannel = null;
    this.realtime = null;
    this.latestSnapshot = undefined;
    this.uiTreeState = new UiTreeState();
    this.displayGen = 1;
    await Promise.allSettled([
      lease && this.releaseLease(lease),
      this.audio?.stop(),
      channel?.close(),
      realtime?.close(),
    ]);
  }
}

/** Host chooses the explicit route; unmodified legacy callers can still supply their own session. */
export type HostLiveSessionCoordinatorOptions =
  Omit<LiveSessionCoordinatorOptions, "createRealtimeSession" | "observeOnly" | "scope"> &
  Omit<HostProviderBridgeOptions, "events" | "mode"> &
  ({ readonly mode: "observe" } | { readonly mode: "control"; readonly scope: SessionScope });

export function createHostLiveSessionCoordinator(options: HostLiveSessionCoordinatorOptions): LiveSessionCoordinator {
  return new LiveSessionCoordinator({
    ...options,
    observeOnly: options.mode === "observe",
    createRealtimeSession: (events) => new HostProviderRealtimeSession({
      host: options.host,
      mode: options.mode,
      asynchronousTools: options.asynchronousTools,
      instructions: options.instructions,
      events,
    }),
  });
}

export async function runLiveHarnessCli(): Promise<void> {
  const conn = await connectHarness();
  const loop = new LiveHarnessLoop(conn);
  let stop: (() => Promise<void>) | undefined;
  try {
    // Only an explicitly configured Host mount starts a model lane. Never open a
    // provider directly from this worker, or infer a route from a chat message.
    const mode = process.env.DUYA_LIVE_MODEL_MODE;
    if (mode === undefined) {
      await loop.runUntilParked();
      return;
    }
    const { createKernelLiveSession } = await import("./realtime/kernel-session.js");
    let scope: AbortSignal | undefined;
    const emit = (topic: string, payload: JsonValue) => {
      if (scope?.aborted) return;
      void conn.emit?.({ topic, payload }).catch(() => {});
    };
    const shared = {
      conn,
      output: {
        onTextDelta: (text: string) => emit("live.text_delta", { text }),
        onInterrupted: () => emit("live.interrupted", {}),
        onError: () => emit("live.model_error", { detail: "Live model connection ended" }),
      },
    };
    const generationResource = process.env.DUYA_LIVE_GENERATION_RESOURCE ?? "";
    const realtimeResource = process.env.DUYA_LIVE_REALTIME_RESOURCE ?? "";
    const runtime = mode === "standard"
      ? createKernelLiveSession({ ...shared, mode, generationResource })
      : mode === "realtime" || mode === "hybrid"
        ? createKernelLiveSession({ ...shared, interaction: "observe", mode, generationResource, realtimeResource })
        : undefined;
    if (!runtime) throw new Error("Unknown configured Live model mode");
    const coordinator = runtime.coordinator;
    const abort = new AbortController();
    scope = abort.signal;
    stop = async () => { abort.abort(); await coordinator.stop(); };
    const ownerCancelled = () => { void stop?.(); };
    conn.abortSignal.addEventListener("abort", ownerCancelled, { once: true });
    try {
      conn.abortSignal.throwIfAborted();
      await coordinator.start();
      await loop.runUntilParked(async (message) => {
        const p = message.payload;
        if (!p || typeof p !== "object" || Array.isArray(p)) return;
        if (p.type === "live.stop") await stop?.();
        else if (p.type === "live.text" && typeof p.text === "string" &&
            Buffer.byteLength(p.text) <= 16_384) coordinator.sendUserText(p.text);
      });
    } finally { conn.abortSignal.removeEventListener("abort", ownerCancelled); }
  } finally {
    await stop?.();
    await conn.close();
  }
}

import { randomUUID } from "node:crypto";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import {
  CaptureFrameBundleResponseSchema,
  DisplaySwitchResultSchema,
  MotorExecutionResultSchema,
  ObserveSnapshotArgsSchema,
  OverlayAnnotationOpSchema,
  PhysicalConfirmRequestSchema,
  PhysicalConfirmResultSchema,
  SemanticActionArgsSchema,
  SessionLeaseViewSchema,
  SessionScopeSchema,
  StreamActionArgsSchema,
  VirtualCursorArgsSchema,
  type ActionNackEvent,
  type CaptureFrameBundleResponse,
  type CompletionPredicate,
  type DisplaySwitchResult,
  type ExecutionFence,
  type FrameDeltaEvent,
  type HudUpdateArgs,
  type MotorExecutionResult,
  type ObserveSnapshotArgs,
  type OverlayAnnotationOp,
  type PhysicalConfirmRequest,
  type PhysicalConfirmResult,
  type PointerMotionProfile,
  type PreemptionEvent,
  type RawVisualFrameEvent,
  type RegionRect,
  type RunMotorMicroTaskArgs,
  type SemanticActionArgs,
  type SemanticOp,
  type SessionLeaseView,
  type SessionScope,
  type StreamActionArgs,
  type UiTreeDiff,
  type VirtualCursorArgs,
  type VisualEncoding,
  type WorldStateSnapshot,
  WorldStateSnapshotSchema,
  RunMotorMicroTaskArgsSchema,
  HudUpdateArgsSchema,
  DisplaySwitchArgsSchema,
} from "../protocol/index.js";
import {
  DataChannelClient,
  type DataChannelClientOptions,
} from "../engine/data-channel-client.js";
import type { ExecutionTelemetryCollector } from "./telemetry.js";
import { UiTreeState } from "./ui-tree-state.js";

export type DesktopActionTarget =
  | { readonly elementId: string }
  | { readonly point: readonly [number, number] };

export type DesktopDataChannelFactory = (
  options: DataChannelClientOptions,
) => DataChannelClient;

export interface DesktopExecutionClientOptions {
  readonly conn: HarnessConnection;
  readonly dataChannelFactory?: DesktopDataChannelFactory;
  readonly telemetry?: ExecutionTelemetryCollector;
  readonly defaultTtlMs?: number;
  readonly maxFps?: number;
  readonly diffThreshold?: number;
  readonly maxEdgePx?: number;
  readonly encodings?: readonly VisualEncoding[];
  readonly displayId?: string;
  readonly stitchMonitors?: boolean;
  readonly includeUiTreeDiff?: boolean;
  readonly onFrameDelta?: (delta: FrameDeltaEvent) => void;
  readonly onRawFrame?: (frame: RawVisualFrameEvent) => void;
  readonly onUiTreeDelta?: (diff: UiTreeDiff) => void;
  readonly onPreemption?: (event: PreemptionEvent) => void;
  readonly onActionNack?: (event: ActionNackEvent) => void;
  readonly onError?: (err: Error) => void;
}

export interface SemanticCallOptions {
  readonly motion?: PointerMotionProfile;
  readonly button?: string;
  readonly displayId?: string;
  readonly deadlineMs?: number;
  readonly sensitive?: boolean;
  readonly signal?: AbortSignal;
  readonly sourceFrameCapturedAtUs?: number;
  readonly modelDispatchedAtUs?: number;
}

export interface TrajectoryPointInput {
  readonly x: number;
  readonly y: number;
  readonly dt_ms: number;
}

export interface MotorTaskInput {
  readonly instruction: string;
  readonly max_steps: number;
  readonly allow_scroll?: boolean;
  readonly target_region?: RegionRect;
  readonly predicate: CompletionPredicate;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  readonly sourceFrameCapturedAtUs?: number;
  readonly modelDispatchedAtUs?: number;
}

export interface ActionStreamChunk {
  readonly op?: SemanticOp;
  readonly target_point?: readonly [number, number];
  readonly delta_xy?: readonly [number, number];
  readonly text_chunk?: string;
  readonly motion?: PointerMotionProfile;
  readonly overlay?: OverlayAnnotationOp;
}

export interface ActionStreamHandle {
  readonly streamId: string;
  readonly aborted: AbortSignal;
  readonly isAborted: boolean;
  readonly nackEvent: ActionNackEvent | undefined;
  pushDelta(chunk: ActionStreamChunk): Promise<void>;
  commit(final?: ActionStreamChunk): Promise<void>;
  cancel(): void;
}

export interface DesktopOverlayClient {
  update(
    args: Omit<HudUpdateArgs, "session_id"> & { readonly session_id?: string },
  ): Promise<void>;
  annotate(annotation: OverlayAnnotationOp): Promise<void>;
  setVirtualCursor(
    args: Omit<VirtualCursorArgs, "session_id"> & { readonly session_id?: string },
  ): Promise<void>;
  requestPhysicalConfirm(
    req: Omit<PhysicalConfirmRequest, "session_id"> & { readonly session_id?: string },
  ): Promise<PhysicalConfirmResult>;
  clear(): Promise<void>;
}

/**
 * Thrown when a desktop mutation is attempted after a fail-closed lock
 * (preemption, action NACK, or uncertain OS input outcome).
 */
export class DesktopMutationLockedError extends Error {
  readonly code = "MUTATION_LOCKED";

  constructor(reason: string) {
    super(`Desktop mutations are locked fail-closed (${reason}); re-acquire after review`);
    this.name = "DesktopMutationLockedError";
  }
}

interface ActiveStreamRecord {
  readonly streamId: string;
  readonly controller: AbortController;
  nackEvent: ActionNackEvent | undefined;
}

const UNCERTAIN_RPC_CODES = new Set([
  "CANCELLED",
  "EFFECT_UNKNOWN",
  "DRIVER_TIMEOUT",
]);

const FAIL_CLOSED_MOTOR_OUTCOMES = new Set<MotorExecutionResult["outcome"]>([
  "preempted_by_human",
  "cancelled_by_kernel",
  "action_nacked",
  "ambiguous_mutation_error",
]);

function mutationOutcomeUncertain(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && UNCERTAIN_RPC_CODES.has(code);
}

function nowUs(): number {
  return Math.max(0, Math.round(Date.now() * 1000));
}

function roundPoint(point: readonly [number, number]): [number, number] {
  return [Math.round(point[0]), Math.round(point[1])];
}

function targetFields(
  target: DesktopActionTarget,
): Pick<SemanticActionArgs, "target_element_id" | "target_point"> {
  if ("elementId" in target) {
    return { target_element_id: target.elementId };
  }
  return { target_point: [target.point[0], target.point[1]] };
}

function combineSignals(
  internal: AbortSignal,
  external?: AbortSignal,
): AbortSignal {
  return external ? AbortSignal.any([internal, external]) : internal;
}

/**
 * Model-agnostic execution SDK wrapping any `HarnessConnection` and optional
 * `DataChannelClient`. Shared by Realtime tool-use harnesses, Decision/Planner
 * loops, Dexter/Motor controllers, and external agents so fencing, lease
 * renewal, UI-tree sync, streaming actions, and fail-closed locking live in one
 * place.
 */
export class DesktopExecutionClient {
  private readonly options: DesktopExecutionClientOptions;
  private readonly conn: HarnessConnection;
  private readonly telemetry?: ExecutionTelemetryCollector;
  private readonly defaultTtlMs: number;
  private readonly uiTreeState = new UiTreeState();
  private readonly inflightControllers = new Set<AbortController>();
  private readonly activeStreams = new Map<string, ActiveStreamRecord>();

  private lease: SessionLeaseView | null = null;
  private dataChannel: DataChannelClient | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private displayGen = 0;
  private lastCapturedAtUs: number | undefined;
  private goalVersion = 0;
  private locked = false;
  private lockReason = "uninitialized";
  private sessionEpoch = 0;

  readonly overlay: DesktopOverlayClient;

  constructor(options: DesktopExecutionClientOptions) {
    this.options = options;
    this.conn = options.conn;
    this.telemetry = options.telemetry;
    this.defaultTtlMs = Math.max(2_000, Math.floor(options.defaultTtlMs ?? 60_000));

    this.overlay = {
      update: async (args) => {
        const sessionId = args.session_id ?? this.requireLease().session_id;
        const parsed = HudUpdateArgsSchema.parse({
          ...args,
          session_id: sessionId,
        });
        await this.conn.invoke(
          "/ext/desktop/hud",
          "update",
          parsed as unknown as JsonValue,
          { idempotencyKey: `hud_upd_${randomUUID()}`, sideEffect: true },
        );
      },
      annotate: async (annotation) => {
        const sessionId = this.requireLease().session_id;
        const parsed = OverlayAnnotationOpSchema.parse(annotation);
        await this.conn.invoke(
          "/ext/desktop/hud",
          "annotate",
          {
            session_id: sessionId,
            annotation: parsed,
          } as unknown as JsonValue,
          { idempotencyKey: `hud_ann_${randomUUID()}`, sideEffect: true },
        );
      },
      setVirtualCursor: async (args) => {
        const sessionId = args.session_id ?? this.requireLease().session_id;
        const parsed = VirtualCursorArgsSchema.parse({
          ...args,
          session_id: sessionId,
        });
        await this.conn.invoke(
          "/ext/desktop/hud",
          "cursor",
          parsed as unknown as JsonValue,
          { idempotencyKey: `hud_cur_${randomUUID()}`, sideEffect: true },
        );
      },
      requestPhysicalConfirm: async (req) => {
        const sessionId = req.session_id ?? this.requireLease().session_id;
        const parsed = PhysicalConfirmRequestSchema.parse({
          ...req,
          session_id: sessionId,
        });
        const reply = await this.conn.invoke(
          "/ext/desktop/hud",
          "confirm",
          parsed as unknown as JsonValue,
          { idempotencyKey: `hud_cfm_${randomUUID()}`, sideEffect: true },
        );
        return PhysicalConfirmResultSchema.parse(reply.output);
      },
      clear: async () => {
        const sessionId = this.lease?.session_id;
        await this.conn.invoke(
          "/ext/desktop/hud",
          "clear",
          (sessionId ? { session_id: sessionId } : {}) as JsonValue,
          { idempotencyKey: `hud_clr_${randomUUID()}`, sideEffect: true },
        );
      },
    };
  }

  get currentLease(): SessionLeaseView | null {
    return this.lease;
  }

  get isLocked(): boolean {
    return this.locked;
  }

  get currentDisplayGen(): number {
    return this.displayGen;
  }

  get uiTree(): UiTreeState {
    return this.uiTreeState;
  }

  resolveFrameTimestamp(overrideUs?: number): number | undefined {
    const ts = overrideUs ?? this.lastCapturedAtUs;
    return ts !== undefined && Number.isFinite(ts) && ts >= 0
      ? Math.round(ts)
      : undefined;
  }

  bumpGoalVersion(): number {
    this.goalVersion += 1;
    return this.goalVersion;
  }

  async acquire(
    scope: SessionScope,
    ttlMs?: number,
  ): Promise<SessionLeaseView> {
    if (this.lease) {
      await this.release();
    }

    const validScope = SessionScopeSchema.parse(scope);
    const effectiveTtlMs = Math.max(2_000, Math.floor(ttlMs ?? this.defaultTtlMs));
    const reply = await this.conn.invoke(
      "/ext/desktop/session",
      "acquire",
      {
        ttl_ms: effectiveTtlMs,
        scope: validScope,
      } as unknown as JsonValue,
      { idempotencyKey: `exec_acq_${randomUUID()}`, sideEffect: true },
    );

    const lease = SessionLeaseViewSchema.parse(reply.output);
    const epoch = ++this.sessionEpoch;
    this.lease = lease;
    this.displayGen = lease.display_gen;
    this.locked = false;
    this.lockReason = "";

    if (lease.perception_socket_path) {
      const dcOptions: DataChannelClientOptions = {
        socketPath: lease.perception_socket_path,
        sessionId: lease.session_id,
        streamToken: lease.stream_token,
        ...(this.options.maxFps !== undefined ? { maxFps: this.options.maxFps } : {}),
        ...(this.options.diffThreshold !== undefined
          ? { diffThreshold: this.options.diffThreshold }
          : {}),
        ...(this.options.maxEdgePx !== undefined
          ? { maxEdgePx: this.options.maxEdgePx }
          : {}),
        ...(this.options.encodings !== undefined
          ? { encodings: this.options.encodings }
          : {}),
        ...(this.options.displayId !== undefined
          ? { displayId: this.options.displayId }
          : {}),
        ...(this.options.stitchMonitors !== undefined
          ? { stitchMonitors: this.options.stitchMonitors }
          : {}),
        ...(this.options.includeUiTreeDiff !== undefined
          ? { includeUiTreeDiff: this.options.includeUiTreeDiff }
          : {}),
        onFrameDelta: (delta) => {
          if (epoch !== this.sessionEpoch) return;
          this.noteFrameMetadata(delta.captured_at_us, delta.display_gen);
          this.options.onFrameDelta?.(delta);
        },
        onRawFrame: (frame) => {
          if (epoch !== this.sessionEpoch) return;
          this.noteFrameMetadata(frame.captured_at_us, frame.display_gen);
          this.options.onRawFrame?.(frame);
        },
        onUiTreeDelta: (diff) => {
          if (epoch !== this.sessionEpoch) return;
          this.uiTreeState.applyDiff(diff);
          this.options.onUiTreeDelta?.(diff);
        },
        onPreemption: (event) => {
          if (epoch !== this.sessionEpoch) return;
          this.lockMutations(`preempted:${event.reason}`);
          this.options.onPreemption?.(event);
        },
        onActionNack: (event) => {
          if (epoch !== this.sessionEpoch) return;
          if (event.display_gen > this.displayGen) {
            this.displayGen = event.display_gen;
          }
          this.lockMutations(`action_nack:${event.reason}`, event);
          this.options.onActionNack?.(event);
        },
        onError: (err) => {
          if (epoch !== this.sessionEpoch) return;
          this.options.onError?.(err);
        },
      };

      const dc = this.options.dataChannelFactory
        ? this.options.dataChannelFactory(dcOptions)
        : new DataChannelClient(dcOptions);

      try {
        await dc.connect();
        this.dataChannel = dc;
      } catch (err) {
        await dc.close().catch(() => {});
        await this.releaseLeaseQuietly(lease);
        this.lease = null;
        throw err;
      }
    }

    this.startRenewalTimer(lease.session_id, effectiveTtlMs, epoch);
    return lease;
  }

  async release(): Promise<void> {
    this.sessionEpoch += 1;
    this.stopRenewalTimer();

    if (this.inflightControllers.size > 0 || this.activeStreams.size > 0) {
      this.locked = true;
      this.lockReason = "released_with_inflight";
    }
    this.abortActiveWork("session_released");

    const dc = this.dataChannel;
    const lease = this.lease;
    this.dataChannel = null;
    this.lease = null;

    await Promise.allSettled([
      dc ? dc.close() : Promise.resolve(),
      lease ? this.releaseLeaseQuietly(lease) : Promise.resolve(),
    ]);
  }

  async observe(
    opts: Partial<ObserveSnapshotArgs> = {},
  ): Promise<WorldStateSnapshot> {
    const parsedArgs = ObserveSnapshotArgsSchema.parse(opts);
    const reply = await this.conn.invoke(
      "/ext/desktop/observe",
      "snapshot",
      parsedArgs as unknown as JsonValue,
      {
        sideEffect: false,
        idempotencyKey: `exec_obs_${randomUUID()}`,
      },
    );
    const snapshot = WorldStateSnapshotSchema.parse(reply.output);
    this.noteFrameMetadata(snapshot.captured_at_us, snapshot.display_gen);
    this.uiTreeState.applySnapshot(snapshot);
    return snapshot;
  }

  async switchDisplay(target: {
    readonly displayId?: string;
    readonly stitchedPoint?: readonly [number, number];
  }): Promise<DisplaySwitchResult> {
    this.assertMutable();
    const lease = this.requireLease();
    const args = DisplaySwitchArgsSchema.parse({
      session_id: lease.session_id,
      ...(target.displayId !== undefined ? { display_id: target.displayId } : {}),
      ...(target.stitchedPoint !== undefined
        ? { stitched_point: roundPoint(target.stitchedPoint) }
        : {}),
    });

    const result = await this.invokeGuarded(
      "/ext/desktop/display",
      "switch",
      args as unknown as JsonValue,
      `exec_dsp_${randomUUID()}`,
    );
    const parsed = DisplaySwitchResultSchema.parse(result.output);
    this.displayGen = parsed.display_gen;
    return parsed;
  }

  async captureFrameBundle(
    historyOffsetMs = 100,
    maxEdgePx = 1024,
  ): Promise<CaptureFrameBundleResponse> {
    if (!this.dataChannel) {
      throw new Error("Perception data channel is not connected");
    }
    const bundle = await this.dataChannel.captureFrameBundle(
      historyOffsetMs,
      maxEdgePx,
    );
    return CaptureFrameBundleResponseSchema.parse(bundle);
  }

  async movePointer(
    point: readonly [number, number],
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "move_pointer",
        target_point: [point[0], point[1]],
      },
      opts,
    );
  }

  async click(
    target: DesktopActionTarget,
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "click",
        ...targetFields(target),
      },
      opts,
    );
  }

  async doubleClick(
    target: DesktopActionTarget,
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "double_click",
        ...targetFields(target),
      },
      opts,
    );
  }

  async rightClick(
    target: DesktopActionTarget,
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "right_click",
        ...targetFields(target),
      },
      opts,
    );
  }

  async drag(
    from: readonly [number, number],
    to: readonly [number, number],
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "drag",
        target_point: [from[0], from[1]],
        drag_end_point: [to[0], to[1]],
      },
      opts,
    );
  }

  async typeText(
    text: string,
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "type_text",
        text,
      },
      opts,
    );
  }

  async pressKeys(
    keys: readonly string[],
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "press_keys",
        keys: [...keys],
      },
      opts,
    );
  }

  async scroll(
    delta: readonly [number, number],
    opts?: SemanticCallOptions & { readonly target?: DesktopActionTarget },
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "scroll",
        scroll_delta: [delta[0], delta[1]],
        ...(opts?.target ? targetFields(opts.target) : {}),
      },
      opts,
    );
  }

  async focus(
    opts?: SemanticCallOptions & { readonly target?: DesktopActionTarget },
  ): Promise<MotorExecutionResult> {
    return this.executeSemantic(
      {
        action: "focus",
        ...(opts?.target ? targetFields(opts.target) : {}),
      },
      opts,
    );
  }

  async playTrajectory(
    points: readonly TrajectoryPointInput[],
    clickAtEnd = false,
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    this.assertMutable();
    const fence = this.buildFence(opts);
    const payload = {
      fence,
      points: points.map((pt) => ({
        x: Math.round(pt.x),
        y: Math.round(pt.y),
        dt_ms: Math.max(0, Math.round(pt.dt_ms)),
      })),
      click_at_end: clickAtEnd,
    };
    const reply = await this.invokeGuarded(
      "/ext/desktop/motor",
      "play_trajectory",
      payload as unknown as JsonValue,
      `exec_trj_${randomUUID()}`,
      opts?.signal,
    );
    return this.handleMotorResult(reply.output, "play_trajectory");
  }

  async runMotorTask(args: MotorTaskInput): Promise<MotorExecutionResult> {
    this.assertMutable();
    const fence = this.buildFence(args);
    const payload: RunMotorMicroTaskArgs = RunMotorMicroTaskArgsSchema.parse({
      fence,
      instruction: args.instruction,
      max_steps: args.max_steps,
      allow_scroll: args.allow_scroll ?? false,
      ...(args.target_region !== undefined
        ? { target_region: args.target_region }
        : {}),
      predicate: args.predicate,
    });
    const reply = await this.invokeGuarded(
      "/ext/desktop/motor",
      "run",
      payload as unknown as JsonValue,
      `exec_mot_${randomUUID()}`,
      args.signal,
    );
    return this.handleMotorResult(reply.output, "motor_run");
  }

  async beginActionStream(
    initial?: ActionStreamChunk,
  ): Promise<ActionStreamHandle> {
    this.assertMutable();
    this.requireLease();

    const streamId = `stream_${randomUUID()}`;
    const controller = new AbortController();
    const record: ActiveStreamRecord = {
      streamId,
      controller,
      nackEvent: undefined,
    };
    this.activeStreams.set(streamId, record);

    let seq = 0;
    let closed = false;

    const sendChunk = async (
      phase: StreamActionArgs["phase"],
      chunk?: ActionStreamChunk,
    ): Promise<void> => {
      if (record.controller.signal.aborted) {
        const reason = record.nackEvent
          ? `Action stream ${streamId} was NACKed (${record.nackEvent.reason})`
          : `Action stream ${streamId} was aborted`;
        throw new Error(reason);
      }
      this.assertMutable();

      const args = StreamActionArgsSchema.parse({
        fence: this.buildFence(),
        stream_id: streamId,
        seq,
        phase,
        ...(chunk?.op !== undefined ? { op: chunk.op } : {}),
        ...(chunk?.target_point !== undefined
          ? { target_point: roundPoint(chunk.target_point) }
          : {}),
        ...(chunk?.delta_xy !== undefined
          ? { delta_xy: roundPoint(chunk.delta_xy) }
          : {}),
        ...(chunk?.text_chunk !== undefined
          ? { text_chunk: chunk.text_chunk }
          : {}),
        ...(chunk?.motion !== undefined ? { motion: chunk.motion } : {}),
        ...(chunk?.overlay !== undefined ? { overlay: chunk.overlay } : {}),
      });
      seq += 1;

      await this.invokeGuarded(
        "/ext/desktop/stream",
        "send",
        args as unknown as JsonValue,
        `exec_str_${streamId}_${args.seq}`,
        record.controller.signal,
      );
    };

    try {
      await sendChunk("begin", initial);
    } catch (err) {
      closed = true;
      this.activeStreams.delete(streamId);
      throw err;
    }

    return {
      streamId,
      aborted: record.controller.signal,
      get isAborted(): boolean {
        return record.controller.signal.aborted;
      },
      get nackEvent(): ActionNackEvent | undefined {
        return record.nackEvent;
      },
      pushDelta: async (chunk) => {
        if (closed && !record.controller.signal.aborted) {
          throw new Error(`Action stream ${streamId} is already committed`);
        }
        await sendChunk("delta", chunk);
      },
      commit: async (final) => {
        if (closed && !record.controller.signal.aborted) {
          throw new Error(`Action stream ${streamId} is already committed`);
        }
        try {
          await sendChunk("ready", final);
        } finally {
          closed = true;
          this.activeStreams.delete(streamId);
        }
      },
      cancel: () => {
        closed = true;
        if (!record.controller.signal.aborted) {
          record.controller.abort("stream_cancelled");
        }
        this.activeStreams.delete(streamId);
      },
    };
  }

  private async executeSemantic(
    fields: Omit<
      SemanticActionArgs,
      "fence" | "motion" | "button" | "display_id"
    >,
    opts?: SemanticCallOptions,
  ): Promise<MotorExecutionResult> {
    this.assertMutable();
    const fence = this.buildFence(opts);
    const parsed = SemanticActionArgsSchema.parse({
      fence,
      ...fields,
      ...(opts?.motion !== undefined ? { motion: opts.motion } : {}),
      ...(opts?.button !== undefined ? { button: opts.button } : {}),
      ...(opts?.displayId !== undefined ? { display_id: opts.displayId } : {}),
    });
    const resource = opts?.sensitive
      ? "/ext/desktop/sensitive"
      : "/ext/desktop/semantic";
    const reply = await this.invokeGuarded(
      resource,
      "execute",
      parsed as unknown as JsonValue,
      `exec_sem_${randomUUID()}`,
      opts?.signal,
    );
    return this.handleMotorResult(reply.output, parsed.action);
  }

  private buildFence(opts?: {
    readonly deadlineMs?: number;
    readonly sourceFrameCapturedAtUs?: number;
    readonly modelDispatchedAtUs?: number;
  }): ExecutionFence {
    const lease = this.requireLease();
    const capturedAtUs = this.resolveFrameTimestamp(
      opts?.sourceFrameCapturedAtUs,
    );
    return {
      session_id: lease.session_id,
      expected_control_gen: lease.control_gen,
      expected_display_gen: this.displayGen,
      ...(capturedAtUs !== undefined
        ? { source_frame_captured_at_us: capturedAtUs }
        : {}),
      model_dispatched_at_us: Math.round(opts?.modelDispatchedAtUs ?? nowUs()),
      ...(opts?.deadlineMs !== undefined
        ? { deadline_ms: Math.round(opts.deadlineMs) }
        : {}),
      advisory_goal_version: this.goalVersion,
    };
  }

  private handleMotorResult(
    output: unknown,
    action: string,
  ): MotorExecutionResult {
    const result = MotorExecutionResultSchema.parse(output);
    if (result.telemetry) {
      this.telemetry?.recordBreakdown(result.telemetry, {
        sessionId: this.lease?.session_id,
        outcome: result.outcome,
        action,
      });
    }
    if (FAIL_CLOSED_MOTOR_OUTCOMES.has(result.outcome)) {
      this.lockMutations(`outcome:${result.outcome}`);
    }
    return result;
  }

  private async invokeGuarded(
    resource: string,
    action: string,
    args: JsonValue,
    idempotencyKey: string,
    externalSignal?: AbortSignal,
  ): Promise<Awaited<ReturnType<HarnessConnection["invoke"]>>> {
    this.assertMutable();
    const controller = new AbortController();
    this.inflightControllers.add(controller);
    try {
      return await this.conn.invoke(resource, action, args, {
        idempotencyKey,
        sideEffect: true,
        signal: combineSignals(controller.signal, externalSignal),
      });
    } catch (err) {
      if (mutationOutcomeUncertain(err)) {
        const code = (err as { code?: string }).code ?? "UNKNOWN";
        this.lockMutations(`rpc_error:${code}`);
      }
      throw err;
    } finally {
      this.inflightControllers.delete(controller);
    }
  }

  private noteFrameMetadata(capturedAtUs: number, displayGen?: number): void {
    if (Number.isFinite(capturedAtUs) && capturedAtUs >= 0) {
      this.lastCapturedAtUs = Math.round(capturedAtUs);
    }
    if (displayGen !== undefined && displayGen > this.displayGen) {
      this.displayGen = displayGen;
    }
  }

  private lockMutations(reason: string, nackEvent?: ActionNackEvent): void {
    this.locked = true;
    this.lockReason = reason;
    this.stopRenewalTimer();
    this.abortActiveWork(reason, nackEvent);
  }

  private abortActiveWork(reason: string, nackEvent?: ActionNackEvent): void {
    for (const controller of this.inflightControllers) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
    this.inflightControllers.clear();

    for (const stream of this.activeStreams.values()) {
      if (nackEvent) {
        stream.nackEvent = nackEvent;
      }
      if (!stream.controller.signal.aborted) {
        stream.controller.abort(reason);
      }
    }
    this.activeStreams.clear();
  }

  private startRenewalTimer(
    sessionId: string,
    ttlMs: number,
    epoch: number,
  ): void {
    this.stopRenewalTimer();
    const intervalMs = Math.max(1_000, Math.floor(ttlMs * 0.5));
    this.renewTimer = setInterval(() => {
      if (epoch !== this.sessionEpoch || this.locked || !this.lease) {
        this.stopRenewalTimer();
        return;
      }
      void this.conn
        .invoke(
          "/ext/desktop/session",
          "renew",
          {
            session_id: sessionId,
            ttl_ms: ttlMs,
          } as unknown as JsonValue,
          { idempotencyKey: `exec_ren_${randomUUID()}`, sideEffect: true },
        )
        .then((reply) => {
          if (epoch !== this.sessionEpoch || !this.lease) return;
          const renewed = SessionLeaseViewSchema.parse(reply.output);
          this.lease = renewed;
          if (renewed.display_gen > this.displayGen) {
            this.displayGen = renewed.display_gen;
          }
        })
        .catch((err) => {
          if (epoch !== this.sessionEpoch) return;
          this.lockMutations("lease_renewal_failed");
          this.options.onError?.(
            err instanceof Error ? err : new Error(String(err)),
          );
        });
    }, intervalMs);
    this.renewTimer.unref?.();
  }

  private stopRenewalTimer(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  private async releaseLeaseQuietly(lease: SessionLeaseView): Promise<void> {
    try {
      await this.conn.invoke(
        "/ext/desktop/session",
        "release",
        { session_id: lease.session_id } as JsonValue,
        { idempotencyKey: `exec_rel_${randomUUID()}`, sideEffect: true },
      );
    } catch {
      // Best-effort release during teardown.
    }
  }

  private requireLease(): SessionLeaseView {
    if (!this.lease) {
      throw new Error("No active desktop control lease; call acquire() first");
    }
    return this.lease;
  }

  private assertMutable(): void {
    if (this.locked) {
      throw new DesktopMutationLockedError(this.lockReason || "locked");
    }
  }
}

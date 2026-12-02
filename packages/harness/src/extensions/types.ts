import type { ModelCompleteRequest, ModelToolDef } from "@duya/ai/schema";
import type { HarnessConnection, InvokeResult } from "@duya/harness-sdk";
import type {
  ChannelMessage,
  EffectIntentRecord,
  JsonValue,
  ResourceDescriptor,
  StateEntryRecord,
  SyscallSpawnRequest,
  UserJournalEventDraft,
  VisibleMount,
} from "@duya/protocol";
import type { CommonControlState } from "../protocol.js";

// ---------------------------------------------------------------------------
// Virtual Filesystem & Resource Discovery (Kernel-confined capability clients)
// ---------------------------------------------------------------------------

export interface VirtualFsReadOptions {
  offset?: number | null;
  maxBytes?: number | null;
  encoding?: "utf8" | "base64";
}

export interface VirtualFsReadResult {
  data: string;
  encoding: string;
  bytesRead: number;
  totalSize: number;
  eof: boolean;
  etag: string | null;
}

export interface VirtualFsWriteOptions {
  encoding?: "utf8" | "base64";
  precondition?:
    | { mode: "any" }
    | { mode: "if_match"; etag: string }
    | { mode: "if_absent" };
  createParents?: boolean;
}

export interface VirtualFsWriteResult {
  etag: string;
  bytesWritten: number;
}

export interface VirtualFsDirEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size: number | null;
}

export interface VirtualFsStatResult {
  exists: boolean;
  kind: "file" | "dir" | "symlink" | "other" | null;
  size: number | null;
  mtimeMs: number | null;
  etag: string | null;
}

export interface VirtualFsClient {
  read(path: string, options?: VirtualFsReadOptions): Promise<VirtualFsReadResult>;
  readText(path: string, maxBytes?: number): Promise<string | null>;
  write(
    path: string,
    data: string,
    options?: VirtualFsWriteOptions,
  ): Promise<VirtualFsWriteResult>;
  readdir(path: string): Promise<VirtualFsDirEntry[]>;
  stat(path: string, computeEtag?: boolean): Promise<VirtualFsStatResult>;
}

export interface ResourceDiscoveryClient {
  list(prefix?: string): Promise<ResourceDescriptor[]>;
}

// ---------------------------------------------------------------------------
// Runtime Handle, Strategy & Agent Definition Contracts
// ---------------------------------------------------------------------------

export interface DraftEntryInput {
  entryId?: string;
  kind: string;
  data: unknown;
}

export interface CommitPatch<TControl extends CommonControlState = CommonControlState> {
  controlState?: TControl;
  appendEntries?: DraftEntryInput[];
  baseEntryId?: string | null;
  ackedSeqs?: number[];
  events?: UserJournalEventDraft[];
  terminal?: boolean;
}

export interface CommitTurnResult {
  cpSeq: number;
  journalSeq: number;
  headEntryId: string | null;
  baseEntryId: string | null;
  entryIds: string[];
}

export interface RuntimeHandle<TControl extends CommonControlState = CommonControlState> {
  readonly actorId: string;
  readonly kernel: HarnessConnection;
  readonly fs: VirtualFsClient;
  readonly resources: ResourceDiscoveryClient;
  readonly state: TControl;
  readonly entries: ReadonlyArray<StateEntryRecord>;
  readonly headEntryId: string | null;
  readonly baseEntryId: string | null;
  readonly mounts: ReadonlyArray<VisibleMount>;
  readonly extensions: ReadonlyArray<HarnessExtension<TControl>>;
  /** Drains steer messages from both local pendingQueue and kernel.pollSteer(). */
  drainSteers(): Promise<ChannelMessage[]>;
  /** Atomically commits controlState + chained state_entries using cp_seq CAS. */
  commitTurn(patch: CommitPatch<TControl>): Promise<CommitTurnResult>;
  /** Parks awaiting a trap; returns true if parked (and closes kernel), or false after enqueuing next_messages. */
  parkForTrap(patch: CommitPatch<TControl>): Promise<boolean>;
  /** Cooperatively parks with a custom reason; returns true if parked (and closes kernel). */
  park(reason: string, patch?: CommitPatch<TControl>): Promise<boolean>;
  /** Spawns a child actor via Kernel syscall. */
  spawn(input: SyscallSpawnRequest): Promise<{ actor_id: string }>;
  /** Sends a channel message to another actor via Kernel syscall. */
  send(input: {
    target_actor_id: string;
    payload: JsonValue;
    idempotency_key: string;
  }): Promise<{ seq: number }>;
}

export interface SetupContext<TControl extends CommonControlState = CommonControlState> {
  readonly actorId: string;
  readonly config: Record<string, unknown>;
  readonly fs: VirtualFsClient;
  readonly resources: ResourceDiscoveryClient;
  readonly mounts: ReadonlyArray<VisibleMount>;
  readonly initialState: TControl | null;
}

export interface ExecutionStrategy<TControl extends CommonControlState = CommonControlState> {
  initialState(): TControl;
  /** Invoked at startup when Kernel reports unresolved side-effect intents (`EFFECT_UNKNOWN`). */
  onUnresolvedEffects?(
    effects: EffectIntentRecord[],
    rt: RuntimeHandle<TControl>,
  ): Promise<void>;
  /** Invoked at startup after bootstrap/recovery when an in-flight turn should resume. */
  onResume?(rt: RuntimeHandle<TControl>): Promise<void>;
  /** Invoked on each channel message (`user_msg` / `steer` / `trap_resolved` / `child_exited`). */
  onMessage(msg: ChannelMessage, rt: RuntimeHandle<TControl>): Promise<void>;
}

export interface AgentDefinition<TControl extends CommonControlState = CommonControlState> {
  protocol: string;
  traits?: string[];
  strategy: ExecutionStrategy<TControl>;
  extensions?: HarnessExtension<TControl>[];
  idleParkMs?: number;
}

// ---------------------------------------------------------------------------
// Tool & Extension Contracts
// ---------------------------------------------------------------------------

export interface ToolInvokeContext {
  readonly kernel: HarnessConnection;
  readonly idempotencyKey: string;
  readonly onStart?: (callId: string) => void;
}

export type ToolExecOutcome =
  | {
      kind: "done";
      callId?: string;
      ok: boolean;
      output: unknown;
      error?: string;
    }
  | {
      kind: "trap_pending";
      callId: string;
      trapId: string;
      idempotencyKey: string;
      resource: string;
      action: string;
      args: Record<string, unknown>;
    };

export interface ToolExecResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly callId?: string;
  ok: boolean;
  output: unknown;
  error?: string;
  offloadedPath?: string;
}

export interface ToolDefinition {
  readonly definition: ModelToolDef;
  /** Whether resuming an approved trap for this tool should request streaming deltas. */
  readonly streamOnTrapResume?: boolean;
  execute(
    input: Record<string, unknown>,
    ctx: ToolInvokeContext,
  ): Promise<ToolExecOutcome>;
  /** Normalizes a resumed trap invocation reply without leaking resource checks into strategies. */
  normalizeTrapResult?(reply: InvokeResult): {
    ok: boolean;
    output: unknown;
    error?: string;
  };
}

export interface ContextSlotInput<TControl extends CommonControlState = CommonControlState> {
  readonly state: TControl;
  readonly entries: ReadonlyArray<StateEntryRecord>;
  readonly mounts: ReadonlyArray<VisibleMount>;
}

export interface ContextSlotPatch {
  pinnedPrefix?: string[];
  dynamicTail?: string[];
}

export interface HarnessExtension<TControl extends CommonControlState = CommonControlState> {
  name: string;
  tools?: ToolDefinition[];
  contextSlots?(ctx: ContextSlotInput<TControl>): Promise<ContextSlotPatch>;
  hooks?: {
    beforeModelCall?(
      req: ModelCompleteRequest,
      rt: RuntimeHandle<TControl>,
    ): Promise<ModelCompleteRequest>;
    afterToolResult?(
      res: ToolExecResult,
      rt: RuntimeHandle<TControl>,
    ): Promise<ToolExecResult>;
    beforeCommit?(
      entries: DraftEntryInput[],
      rt: RuntimeHandle<TControl>,
    ): Promise<DraftEntryInput[]>;
  };
}

// ---------------------------------------------------------------------------
// Small Type Guards & Helpers
// ---------------------------------------------------------------------------

export function isCancelledError(
  err: unknown,
): err is Error & { code: "CANCELLED"; callId?: string } {
  return (
    Boolean(err) &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "CANCELLED"
  );
}

export function asJsonRecord(value: unknown): Record<string, JsonValue> {
  return (value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {}) as Record<string, JsonValue>;
}

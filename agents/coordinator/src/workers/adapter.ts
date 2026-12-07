import type { ConsumerBindingPlan } from "@duya/plugin";
import type {
  CapabilityGrant,
  ChannelMessage,
  ContractSlotBindingRecord,
  GrantSpec,
  JsonValue,
  SupervisionPolicy,
  SyscallSpawnRequest,
} from "@duya-ai/protocol";
import {
  COORDINATOR_PROTOCOL_ID,
  parseCoordinatorInboundMessage,
  spawnKey,
  taskCorrelationId,
  type ProjectControlState,
  type TaskRecord,
  type TaskResultPayload,
  type WorkerTaskAssignment,
  type WorkerTemplate,
} from "../protocol.js";
import { buildIsolatedChildMounts } from "../worktree.js";

export const DEFAULT_WORKER_SUPERVISION: SupervisionPolicy = {
  on_parent_terminate: "cascade_kill",
  on_parent_cancel: "propagate_cancel",
  on_child_failure: "notify_parent",
};

export const EMPTY_GRANT_CONSTRAINTS: GrantSpec["constraints"] = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: null,
};

export interface WorkerSpawnContext {
  coordinatorActorId: string;
  projectId: string;
  task: TaskRecord;
  worktreePath?: string;
  parentGrants: readonly CapabilityGrant[];
  /** Kernel-trusted contract slot bindings populated by `bootstrap().contract_slots` (PR #693). */
  trustedContractSlots?: Readonly<Record<string, ContractSlotBindingRecord>>;
  /** Optional consumer-scoped contract binding plan injected via AGENT_CONTRACT_BINDINGS. */
  contractPlan?: ConsumerBindingPlan | null;
}

export interface WorkerAdapter {
  readonly template: WorkerTemplate;
  readonly requiresWorktree: boolean;
  buildSpawnRequest(ctx: WorkerSpawnContext): SyscallSpawnRequest;
  normalizeInboundMessage(
    msg: ChannelMessage,
    state: ProjectControlState,
  ): TaskResultPayload | null;
}

function inheritConstraintsFor(
  parentGrants: readonly CapabilityGrant[],
  resource: string,
): GrantSpec["constraints"] {
  for (const grant of parentGrants) {
    if (grant.revoked_at_ms != null || grant.policy === "deny") continue;
    const covers =
      grant.resource_pattern === "*" ||
      grant.resource_pattern === resource ||
      (grant.resource_pattern.endsWith("/*") &&
        resource.startsWith(grant.resource_pattern.slice(0, -1)));
    if (covers) {
      return grant.constraints;
    }
  }
  return EMPTY_GRANT_CONSTRAINTS;
}

function buildBaseGrants(
  coordinatorActorId: string,
  task: TaskRecord,
  parentGrants: readonly CapabilityGrant[],
): GrantSpec[] {
  const actorResource = `/actors/${coordinatorActorId}`;
  return [
    {
      resource_pattern: "/fs",
      actions: ["stat", "read", "readdir", "write"],
      policy: "allow",
      constraints: inheritConstraintsFor(parentGrants, "/fs"),
      expires_at_ms: null,
    },
    {
      resource_pattern: actorResource,
      actions: ["send"],
      policy: "allow",
      constraints: inheritConstraintsFor(parentGrants, actorResource),
      expires_at_ms: null,
    },
    ...task.grants,
  ];
}

function collectModelGrants(parentGrants: readonly CapabilityGrant[]): GrantSpec[] {
  const out: GrantSpec[] = [];
  for (const grant of parentGrants) {
    if (grant.revoked_at_ms != null || grant.policy === "deny") continue;
    if (
      grant.resource_pattern === "/models/*" ||
      grant.resource_pattern.startsWith("/models/") ||
      grant.resource_pattern === "*"
    ) {
      out.push({
        resource_pattern: grant.resource_pattern === "*" ? "/models/*" : grant.resource_pattern,
        actions: grant.actions.includes("*") ? ["complete"] : [...grant.actions],
        policy: grant.policy,
        constraints: grant.constraints,
        expires_at_ms: grant.expires_at_ms,
      });
    }
  }
  return out;
}

function parseTaskCorrelation(correlationId: string): { taskId: string; attempt: number } | null {
  const match = /^task:(.+):a(\d+)$/.exec(correlationId);
  if (!match) return null;
  const attempt = Number(match[2]);
  if (!Number.isInteger(attempt) || attempt < 1) return null;
  return { taskId: match[1], attempt };
}

function normalizeWorkspacePath(filePath: string): string {
  if (filePath.startsWith("/workspace/")) return filePath;
  if (filePath.startsWith("/")) return filePath;
  return `/workspace/${filePath.replace(/^\.\//, "")}`;
}

export class CoordinatorWorkerAdapter implements WorkerAdapter {
  readonly template = "duya-coordinator-worker" as const;
  readonly requiresWorktree = false;

  buildSpawnRequest(ctx: WorkerSpawnContext): SyscallSpawnRequest {
    const correlationId = taskCorrelationId(ctx.task.id, ctx.task.active_attempt);
    const assignment: WorkerTaskAssignment = {
      kind: "task.assign",
      protocol: COORDINATOR_PROTOCOL_ID,
      project_id: ctx.projectId,
      task_id: ctx.task.id,
      attempt: ctx.task.active_attempt,
      title: ctx.task.title,
      parent_actor_id: ctx.coordinatorActorId,
      correlation_id: correlationId,
      actions: ctx.task.actions,
    };
    return {
      harness_template: this.template,
      mounts: buildIsolatedChildMounts(ctx.worktreePath),
      grants: buildBaseGrants(ctx.coordinatorActorId, ctx.task, ctx.parentGrants),
      budget: null,
      supervision: DEFAULT_WORKER_SUPERVISION,
      metadata: {
        protocol: COORDINATOR_PROTOCOL_ID,
        project_id: ctx.projectId,
        task_id: ctx.task.id,
        attempt: ctx.task.active_attempt,
      },
      initial_message: assignment as unknown as JsonValue,
      idempotency_key: spawnKey(ctx.projectId, ctx.task.id, ctx.task.active_attempt),
    };
  }

  normalizeInboundMessage(msg: ChannelMessage): TaskResultPayload | null {
    if (!msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) return null;
    if ((msg.payload as Record<string, unknown>).kind !== "task.result") return null;
    const parsed = parseCoordinatorInboundMessage(msg.payload);
    return parsed.kind === "task.result" ? parsed : null;
  }
}

/**
 * Adapter for delegating isolated coding tasks to the built-in `duya-coding`
 * harness without importing any code from `@duya/agent-coding`.
 */
export class CodingAgentWorkerAdapter implements WorkerAdapter {
  readonly template = "duya-coding" as const;
  readonly requiresWorktree = true;

  buildSpawnRequest(ctx: WorkerSpawnContext): SyscallSpawnRequest {
    const trustedSlot = ctx.trustedContractSlots?.coding_worker;
    const envSlot = ctx.contractPlan?.slots.coding_worker;
    const resolvedHarnessTemplate =
      (trustedSlot?.kind === "harness" && trustedSlot.harness_template
        ? trustedSlot.harness_template
        : undefined) ??
      (envSlot?.kind === "harness" && envSlot.harnessName
        ? envSlot.harnessName
        : undefined) ??
      this.template;
    const readOnlyWorkspace =
      trustedSlot?.authority?.read_only_workspace === true ||
      envSlot?.authority?.readOnlyWorkspace === true;
    const providerPluginId = trustedSlot?.provider_plugin_id ?? envSlot?.providerPluginId;
    const delegationTaskId = taskCorrelationId(ctx.task.id, ctx.task.active_attempt);
    const grants: GrantSpec[] = [
      ...buildBaseGrants(ctx.coordinatorActorId, ctx.task, ctx.parentGrants),
      ...collectModelGrants(ctx.parentGrants),
    ];
    if (ctx.task.allow_process) {
      grants.push({
        resource_pattern: "/process",
        actions: ["run"],
        policy: "allow",
        constraints: inheritConstraintsFor(ctx.parentGrants, "/process"),
        expires_at_ms: null,
      });
    }

    const promptSections = [
      `Task (${ctx.task.id}): ${ctx.task.title}`,
      ...(ctx.task.prompt ? [ctx.task.prompt] : []),
      ...(ctx.task.active_attempt > 1 && ctx.task.last_error
        ? [`Previous attempt (#${ctx.task.active_attempt - 1}) failed verification — fix this before finishing:\n${ctx.task.last_error}`]
        : []),
      [
        "Workspace & Shared Memory Rules:",
        "- Read `/memory/context.md` (read-only mount) for shared project context and conventions.",
        "- Perform all edits strictly inside `/workspace` (your isolated per-task Git worktree).",
        "- Do not push, merge, or modify files outside `/workspace`.",
      ].join("\n"),
      "When finished, return a JSON object with summary, changed_files, verification, artifacts, and open_questions. The last four fields are arrays of strings.",
    ];

    const mounts = buildIsolatedChildMounts(ctx.worktreePath).map((m) =>
      readOnlyWorkspace && m.virtual_path === "/workspace"
        ? { ...m, mode: "read_only" as const }
        : m,
    );

    return {
      harness_template: resolvedHarnessTemplate,
      ...(trustedSlot ? { slot: "coding_worker" } : {}),
      mounts,
      grants,
      budget: null,
      supervision: DEFAULT_WORKER_SUPERVISION,
      metadata: {
        protocol: COORDINATOR_PROTOCOL_ID,
        project_id: ctx.projectId,
        task_id: ctx.task.id,
        attempt: ctx.task.active_attempt,
        mode: "one_shot",
        role: "worker",
        ...(providerPluginId ? { contract_slot: "coding_worker", provider_plugin_id: providerPluginId } : {}),
      },
      initial_message: {
        kind: "user_msg",
        content: [{ type: "text", text: promptSections.join("\n\n") }],
        delegation: {
          task_id: delegationTaskId,
          mode: "one_shot",
        },
      },
      idempotency_key: spawnKey(ctx.projectId, ctx.task.id, ctx.task.active_attempt),
    };
  }

  normalizeInboundMessage(
    msg: ChannelMessage,
    state: ProjectControlState,
  ): TaskResultPayload | null {
    if (msg.sender.kind !== "actor") return null;
    if (!msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) return null;
    const payload = msg.payload as Record<string, unknown>;
    if (payload.kind !== "coding.subagent_result") return null;

    const rawResult = payload.result;
    if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) return null;
    const res = rawResult as Record<string, unknown>;

    const rawTaskId = typeof res.task_id === "string" ? res.task_id : msg.correlation_id ?? "";
    const parsedCorr = parseTaskCorrelation(rawTaskId);

    let taskId = parsedCorr?.taskId;
    let attempt = parsedCorr?.attempt;
    if (!taskId || !attempt) {
      const matched = Object.values(state.tasks).find(
        (t) => t.child_actor_id === msg.sender.id,
      );
      if (!matched) return null;
      taskId = matched.id;
      attempt = matched.active_attempt;
    }

    const rawStatus = typeof res.status === "string" ? res.status : "failed";
    const status: TaskResultPayload["status"] =
      rawStatus === "completed" ? "completed" : "failed";
    const summary =
      typeof res.summary === "string" && res.summary.trim().length > 0
        ? res.summary.trim()
        : `duya-coding finished with status=${rawStatus}`;

    const changedFiles = Array.isArray(res.changed_files)
      ? res.changed_files
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map(normalizeWorkspacePath)
      : [];

    return {
      kind: "task.result",
      project_id: state.project_id,
      task_id: taskId,
      attempt,
      status,
      summary,
      outputs: rawResult as JsonValue,
      modified_paths: changedFiles,
      ...(status === "failed" ? { error: summary } : {}),
    };
  }
}

export class CliWorkerAdapter implements WorkerAdapter {
  readonly template = "duya-cli-worker" as const;
  readonly requiresWorktree = true;

  buildSpawnRequest(ctx: WorkerSpawnContext): SyscallSpawnRequest {
    const correlationId = taskCorrelationId(ctx.task.id, ctx.task.active_attempt);
    const assignment: WorkerTaskAssignment = {
      kind: "task.assign",
      protocol: COORDINATOR_PROTOCOL_ID,
      project_id: ctx.projectId,
      task_id: ctx.task.id,
      attempt: ctx.task.active_attempt,
      title: ctx.task.title,
      parent_actor_id: ctx.coordinatorActorId,
      correlation_id: correlationId,
      actions: ctx.task.actions,
    };
    const grants: GrantSpec[] = [...buildBaseGrants(ctx.coordinatorActorId, ctx.task, ctx.parentGrants)];
    if (!grants.some((g) => g.resource_pattern === "/process")) {
      grants.push({
        resource_pattern: "/process",
        actions: ["run"],
        policy: "allow",
        constraints: inheritConstraintsFor(ctx.parentGrants, "/process"),
        expires_at_ms: null,
      });
    }
    return {
      harness_template: this.template,
      mounts: buildIsolatedChildMounts(ctx.worktreePath),
      grants,
      budget: null,
      supervision: DEFAULT_WORKER_SUPERVISION,
      metadata: {
        protocol: COORDINATOR_PROTOCOL_ID,
        project_id: ctx.projectId,
        task_id: ctx.task.id,
        attempt: ctx.task.active_attempt,
      },
      initial_message: assignment as unknown as JsonValue,
      idempotency_key: spawnKey(ctx.projectId, ctx.task.id, ctx.task.active_attempt),
    };
  }

  normalizeInboundMessage(msg: ChannelMessage): TaskResultPayload | null {
    if (!msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) return null;
    if ((msg.payload as Record<string, unknown>).kind !== "task.result") return null;
    const parsed = parseCoordinatorInboundMessage(msg.payload);
    return parsed.kind === "task.result" ? parsed : null;
  }
}

const ADAPTERS: ReadonlyMap<WorkerTemplate, WorkerAdapter> = new Map<WorkerTemplate, WorkerAdapter>([
  ["duya-coordinator-worker", new CoordinatorWorkerAdapter()],
  ["duya-coding", new CodingAgentWorkerAdapter()],
  ["duya-cli-worker", new CliWorkerAdapter()],
]);

export function getWorkerAdapter(template: WorkerTemplate): WorkerAdapter {
  const adapter = ADAPTERS.get(template);
  if (!adapter) {
    throw new Error(`No WorkerAdapter registered for template: ${template}`);
  }
  return adapter;
}

export function normalizeWorkerReceiptMessage(
  msg: ChannelMessage,
  state: ProjectControlState,
): TaskResultPayload | null {
  for (const adapter of ADAPTERS.values()) {
    const normalized = adapter.normalizeInboundMessage(msg, state);
    if (normalized) return normalized;
  }
  return null;
}

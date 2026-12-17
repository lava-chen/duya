import type { ToolCapability } from "./capability.js";
import type { ToolDefinition } from "../shared.js";
import { createHash } from "node:crypto";
import { CODING_PROTOCOL_ID, CODING_TRAITS, type CodingControlState } from "../../protocol.js";

export const spawnCapability: ToolCapability = { kind: "actor", action: "spawn" };

const TASK_RESULT_INSTRUCTIONS =
  "When reviewing repository changes, prefer git_status and git_diff if available; do not substitute an unapproved shell. When finished, return a JSON object with summary, changed_files, verification, artifacts, and open_questions. The last four fields are arrays of strings.";

function taskLabel(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, limit) || undefined;
}

function delegatedPrompt(prompt: string, context?: string): string {
  return [prompt, ...(context ? [`Context:\n${context}`] : []), TASK_RESULT_INSTRUCTIONS].join("\n\n");
}

export interface AgentWaitTarget { child_actor_id: string; task_id: string }
export interface AgentWaitRequest { targets: AgentWaitTarget[]; mode: "all" | "any" }

export function parseAgentWait(value: unknown): AgentWaitRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (input.mode !== "all" && input.mode !== "any") return null;
  if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > 256) return null;
  const targets: AgentWaitTarget[] = [];
  const ids = new Set<string>();
  for (const item of input.targets) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const target = item as Record<string, unknown>;
    if (typeof target.child_actor_id !== "string" || !target.child_actor_id ||
        typeof target.task_id !== "string" || !target.task_id || target.task_id.length > 256 ||
        ids.has(target.child_actor_id)) return null;
    ids.add(target.child_actor_id);
    targets.push({ child_actor_id: target.child_actor_id, task_id: target.task_id });
  }
  return { targets, mode: input.mode };
}

export const waitAgentTool: ToolDefinition = {
  capability: { kind: "actor", action: "wait", requires: ["read_entries"] },
  definition: {
    name: "wait_agent",
    description: "Wait for delegated tasks to return a receipt or reach a terminal state.",
    inputSchema: {
      type: "object",
      properties: {
        targets: { type: "array", items: { type: "object", properties: {
          child_actor_id: { type: "string" }, task_id: { type: "string" },
        }, required: ["child_actor_id", "task_id"] } },
        mode: { type: "string", enum: ["all", "any"] },
      },
      required: ["targets", "mode"],
    },
  },
  async execute(input, ctx) {
    const request = parseAgentWait(input);
    if (!request) return { kind: "done", ok: false, output: null, error: "Invalid agent wait targets or mode" };
    const known = (ctx.controlState as CodingControlState | undefined)?.childAgents ?? {};
    if (request.targets.some(({ child_actor_id, task_id }) => known[child_actor_id]?.taskId !== task_id)) {
      return { kind: "done", ok: false, output: null, error: "Use the current child actor and task IDs returned by spawn_agent, send_input, or list_agents" };
    }
    return { kind: "suspend", reason: "waiting_for_actors", uiKind: "coding.wait_agent", payload: {
      mode: request.mode, targets: request.targets.map((target) => ({ ...target })),
    } };
  },
};

export const listAgentsTool: ToolDefinition = {
  capability: { kind: "actor", action: "list" },
  readOnly: true,
  definition: { name: "list_agents", description: "List supervised child actors and their current status.",
    inputSchema: { type: "object", properties: {} } },
  async execute(_input, ctx) {
    try {
      const actors = await ctx.kernel.actors.list({ limit: 256 });
      const known = (ctx.controlState as CodingControlState | undefined)?.childAgents ?? {};
      return { kind: "done", ok: true, output: { actors: actors.map((actor) => ({
        ...actor, ...(known[actor.child_actor_id] ?? {}),
      })) } };
    } catch (error) {
      return { kind: "done", ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
    }
  },
};

export const cancelAgentTool: ToolDefinition = {
  capability: { kind: "actor", action: "cancel" },
  definition: { name: "cancel_agent", description: "Interrupt a child cooperatively or kill it and its descendants.",
    inputSchema: { type: "object", properties: { child_actor_id: { type: "string" },
      force: { type: "boolean" } }, required: ["child_actor_id"] } },
  async execute(input, ctx) {
    if (typeof input.child_actor_id !== "string" || !input.child_actor_id) {
      return { kind: "done", ok: false, output: null, error: "child_actor_id is required" };
    }
    try {
      const result = await ctx.kernel.actors.cancel({ child_actor_id: input.child_actor_id, force: input.force === true });
      return { kind: "done", ok: true, output: result };
    } catch (error) {
      return { kind: "done", ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
    }
  },
};

export const sendInputTool: ToolDefinition = {
  capability: { kind: "actor", action: "send", requires: ["list"] },
  definition: { name: "send_input", description: "Send a new task to a supervised reusable child agent.",
    inputSchema: { type: "object", properties: { child_actor_id: { type: "string" },
      prompt: { type: "string" }, taskBrief: { type: "string", maxLength: 140 } }, required: ["child_actor_id", "prompt"] } },
  async execute(input, ctx) {
    if (typeof input.child_actor_id !== "string" || !input.child_actor_id ||
        typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 32000) {
      return { kind: "done", ok: false, output: null, error: "child_actor_id and a prompt of 1–32000 characters are required" };
    }
    try {
      const known = (ctx.controlState as CodingControlState | undefined)?.childAgents?.[input.child_actor_id];
      if (known?.mode !== "reusable") throw new Error("Child is not a known reusable agent");
      const children = await ctx.kernel.actors.list({ limit: 256 });
      if (!children.some((child) => child.child_actor_id === input.child_actor_id &&
          child.status !== "FAILED" && child.status !== "TERMINATED")) {
        throw new Error("Child is not supervised or has terminated");
      }
      const taskId = `task_${createHash("sha256").update(ctx.idempotencyKey).digest("hex")}`;
      await ctx.kernel.actors.send({ target_actor_id: input.child_actor_id,
        idempotency_key: ctx.idempotencyKey, correlation_id: taskId,
        payload: { kind: "user_msg", content: [{ type: "text", text: delegatedPrompt(input.prompt.trim()) }],
          delegation: { task_id: taskId, mode: "reusable" } } });
      return { kind: "done", ok: true, output: { child_actor_id: input.child_actor_id, task_id: taskId,
        taskBrief: taskLabel(input.taskBrief, 140) ?? taskLabel(input.prompt, 140)! } };
    } catch (error) {
      return { kind: "done", ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
    }
  },
};

import type { AttenuatedMountSpec, CommonControlState, HarnessExtension, ToolExecOutcome, ToolInvokeContext } from "../shared.js";
import type { SlotContractBinding } from "@duya/plugin";
import type { GrantSpec, SupervisionPolicy, VisibleMount } from "@duya-ai/protocol";
import { RolePolicies } from "../subagents/roles.js";
import { buildDelegatedGrants } from "../subagents/delegation.js";

export interface SubagentExtensionOptions {
  /** Deterministic extension sort weight (default 30). */
  order?: number;
  /**
   * Default harness template when neither `slot` nor `harnessTemplate` is supplied.
   * Stays on the built-in Coding template so explorer, reviewer, and worker
   * do not silently redirect when an external contract is bound.
   */
  defaultHarnessTemplate?: string;
  /**
   * Resolved contract slots injected by the host Binding Plan.
   * Harness slots can be targeted by slot name via `spawn_agent({ slot })`.
   */
  slotBindings?: Readonly<Record<string, SlotContractBinding>>;
  /**
   * Extra templates the session grant already allows. Advertised on
   * `spawn_agent` and not used as the default.
   */
  additionalHarnessTemplates?: readonly string[];
  /** Optional Kernel capability grants passed to spawned child actors. */
  defaultGrants?: ReadonlyArray<GrantSpec>;
  /** Supervision policy for spawned subagents. */
  supervision?: SupervisionPolicy;
  roles?: RolePolicies;
}

const DEFAULT_SUBAGENT_SUPERVISION: SupervisionPolicy = {
  on_parent_terminate: "cascade_kill",
  on_parent_cancel: "propagate_cancel",
  on_child_failure: "notify_parent",
};

function buildChildMounts(
  parentMounts: ReadonlyArray<VisibleMount> | undefined,
  readOnlyWorkspace: boolean,
): AttenuatedMountSpec[] {
  if (!parentMounts || parentMounts.length === 0) return [];
  const workspaceMounts = parentMounts.filter(
    (m) => m.virtual_path === "/workspace" || m.virtual_path.startsWith("/workspace/"),
  );
  const selected = workspaceMounts.length > 0 ? workspaceMounts : parentMounts;
  return selected.map((m) => ({
    fromParentPath: m.virtual_path,
    asChildPath: m.virtual_path,
    mode: readOnlyWorkspace ? "read_only" : m.mode,
  }));
}

/** Subagent tools use Kernel supervision and attenuated capabilities. */
export function createSubagentExtension<
  TControl extends CommonControlState = CommonControlState,
>(options: SubagentExtensionOptions = {}): HarnessExtension<TControl> {
  const order = options.order ?? 30;
  // Roles share this default. Contract resolution may bind external slots,
  // but replacing the default would silently redirect explorer, reviewer, and worker.
  const defaultTemplate = options.defaultHarnessTemplate ?? "duya-coding";
  const harnessSlots = new Map<string, SlotContractBinding>();
  for (const [slotName, binding] of Object.entries(options.slotBindings ?? {})) {
    if (binding.kind === "harness" && binding.harnessName) {
      harnessSlots.set(slotName, binding);
    }
  }
  const slotTemplates = [...harnessSlots.values()]
    .map((binding) => binding.harnessName!)
    .filter((name) => name.trim().length > 0);
  const additionalTemplates = [...new Set(
    [...(options.additionalHarnessTemplates ?? []), ...slotTemplates]
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && name !== defaultTemplate),
  )];
  const harnessTemplateDescription = additionalTemplates.length === 0
    ? `Optional harness template name (default "${defaultTemplate}").`
    : `Optional harness template name (default "${defaultTemplate}"). Also granted: ${additionalTemplates.join(", ")}. Explorer, reviewer, and worker keep the default template.`;
  const slotNames = [...harnessSlots.keys()].sort((a, b) => a.localeCompare(b));
  const slotDescription = slotNames.length === 0
    ? "Optional bound contract slot name to delegate to."
    : `Optional bound contract slot name (${slotNames.map((name) => `"${name}" -> ${harnessSlots.get(name)!.harnessName}`).join(", ")}).`;
  const supervision = options.supervision ?? DEFAULT_SUBAGENT_SUPERVISION;
  const roles = options.roles ?? new RolePolicies();

  const spawnAgentTool: ToolDefinition = {
    capability: spawnCapability,
    readOnly: false,
    definition: {
      name: "spawn_agent",
      description:
        "Spawn an isolated child agent actor with attenuated workspace mounts to explore or execute a delegated task asynchronously.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "Clear, self-contained task instruction sent as the child agent's initial message.",
          },
          name: { type: "string", maxLength: 48, description: "A short, human-readable child name, e.g. Composer reviewer." },
          taskBrief: { type: "string", maxLength: 140, description: "One line for the user describing this assignment." },
          slot: {
            type: "string",
            description: slotDescription,
          },
          harnessTemplate: {
            type: "string",
            description: harnessTemplateDescription,
          },
          readOnlyWorkspace: {
            type: "boolean",
            description: "Attenuate workspace mounts to read-only (`read_only`) when true.",
          },
          role: {
            type: "string",
            description: "Role policy name (explorer, reviewer, or worker by default; explorer when omitted).",
          },
          mode: { type: "string", enum: ["one_shot", "reusable"] },
          context: { type: "string", description: "Concise task context; do not include full conversation history." },
          budget_ratio: { type: "number", minimum: 0.0001, maximum: 1 },
        },
        required: ["prompt"],
      },
    },
    async execute(
      input: Record<string, unknown>,
      ctx: ToolInvokeContext,
    ): Promise<ToolExecOutcome> {
      const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
      if (!prompt) {
        return {
          kind: "done",
          ok: false,
          output: null,
          error: "spawn_agent requires a non-empty 'prompt'",
        };
      }
      if (!ctx.spawnAttenuated) {
        return {
          kind: "done",
          ok: false,
          output: null,
          error: "spawnAttenuated is unavailable in this runtime",
        };
      }

      const requestedSlot =
        typeof input.slot === "string" && input.slot.trim() ? input.slot.trim() : undefined;
      const explicitTemplate =
        typeof input.harnessTemplate === "string" && input.harnessTemplate.trim()
          ? input.harnessTemplate.trim()
          : undefined;
      let resolvedSlot: SlotContractBinding | undefined;
      if (requestedSlot) {
        resolvedSlot = harnessSlots.get(requestedSlot);
        if (!resolvedSlot?.harnessName) {
          return {
            kind: "done",
            ok: false,
            output: null,
            error: `Contract slot "${requestedSlot}" is not bound to an active harness`,
          };
        }
        if (explicitTemplate && explicitTemplate !== resolvedSlot.harnessName) {
          return {
            kind: "done",
            ok: false,
            output: null,
            error: `Contract slot "${requestedSlot}" is bound to "${resolvedSlot.harnessName}", not "${explicitTemplate}"`,
          };
        }
      }

      const harnessTemplate = resolvedSlot?.harnessName ?? explicitTemplate ?? defaultTemplate;
      const defaultRole =
        (requestedSlot === "coordinator" || (resolvedSlot?.authority?.maxSpawnDepth ?? 0) >= 2) &&
        roles.get("coordinator")
          ? "coordinator"
          : "explorer";
      const role = typeof input.role === "string" && input.role.trim() ? input.role.trim() : defaultRole;
      const mode = input.mode === undefined ? "one_shot" : input.mode;
      const ratio = input.budget_ratio === undefined ? 0.25 : input.budget_ratio;
      const context = typeof input.context === "string" ? input.context.trim() : "";
      if ((mode !== "one_shot" && mode !== "reusable") || typeof ratio !== "number" ||
          !Number.isFinite(ratio) || ratio < 0.0001 || ratio > 1 || prompt.length > 32000 || context.length > 16000) {
        return { kind: "done", ok: false, output: null, error: "Invalid mode, budget ratio, or task size" };
      }

      try {
        const policy = roles.get(role);
        if (!policy) throw new Error(`Unknown subagent role: ${role}`);
        if (!ctx.actorId) throw new Error("Parent actor identity is unavailable");
        const readOnlyWorkspace =
          input.readOnlyWorkspace === true ||
          Boolean(policy?.readOnlyWorkspace) ||
          Boolean(resolvedSlot?.authority?.readOnlyWorkspace);
        const grants = buildDelegatedGrants(policy, await ctx.kernel.actors.capabilities(), ctx.actorId);
        const taskId = `task_${createHash("sha256").update(ctx.idempotencyKey).digest("hex")}`;
        const name = taskLabel(input.name, 48);
        const taskBrief = taskLabel(input.taskBrief, 140) ?? taskLabel(prompt, 140) ?? role;
        const parentPermissions = (ctx.controlState as { permissions?: unknown } | undefined)?.permissions;
        const { actorId } = await ctx.spawnAttenuated({
          harnessTemplate,
          ...(requestedSlot ? { slot: requestedSlot } : {}),
          mounts: ctx.workspace
            ? ctx.workspace.roots.map(({ path, mode }) => ({
              fromParentPath: path,
              asChildPath: path,
              mode: readOnlyWorkspace ? "read_only" : mode,
            }))
            : buildChildMounts(ctx.mounts, readOnlyWorkspace),
          grants,
          budgetRatioBps: Math.max(1, Math.floor(ratio * 10_000)),
          supervision,
          metadata: {
            ...(name ? { title: name } : {}),
            task_brief: taskBrief,
            role,
            mode,
            ...(requestedSlot ? { slot: requestedSlot } : {}),
            task_id: taskId,
            protocol: CODING_PROTOCOL_ID,
            traits: [...CODING_TRAITS],
            ...(parentPermissions !== undefined ? { duya_coding_permissions: parentPermissions } : {}),
          },
          initialMessage: {
            kind: "user_msg",
            content: [{ type: "text", text: delegatedPrompt(prompt, context) }],
            delegation: {
              task_id: taskId,
              mode,
              ...(parentPermissions !== undefined ? { permissions: parentPermissions } : {}),
            },
          },
          idempotencyKey: ctx.idempotencyKey,
        });
        return {
          kind: "done",
          ok: true,
          output: {
            child_actor_id: actorId,
            task_id: taskId,
            ...(name ? { name } : {}),
            taskBrief,
            role,
            mode,
            harnessTemplate,
            ...(requestedSlot ? { slot: requestedSlot } : {}),
          },
        };
      } catch (err) {
        return {
          kind: "done",
          ok: false,
          output: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };

  return {
    name: "subagents",
    order,
    tools: [spawnAgentTool, waitAgentTool, sendInputTool, listAgentsTool, cancelAgentTool],
  };
}

import type {
  AttenuatedMountSpec,
  CommonControlState,
  HarnessExtension,
  ToolDefinition,
  ToolExecOutcome,
  ToolInvokeContext,
} from "../shared.js";
import type { GrantSpec, SupervisionPolicy, VisibleMount } from "@duya/protocol";

export interface SubagentExtensionOptions {
  /** Deterministic extension sort weight (default 30). */
  order?: number;
  /** Default harness template when `harnessTemplate` is omitted (default `"duya-coding"`). */
  defaultHarnessTemplate?: string;
  /** Optional Kernel capability grants passed to spawned child actors. */
  defaultGrants?: ReadonlyArray<GrantSpec>;
  /** Supervision policy for spawned subagents. */
  supervision?: SupervisionPolicy;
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

/**
 * In-process subagent extension (`spawn_agent`) built on Kernel `spawnAttenuated`.
 *
 * `stop_agent` is intentionally deferred until Kernel exposes a child-actor
 * cancel/signal syscall on `HarnessConnection`, avoiding ineffective channel-based stops.
 */
export function createSubagentExtension<
  TControl extends CommonControlState = CommonControlState,
>(options: SubagentExtensionOptions = {}): HarnessExtension<TControl> {
  const order = options.order ?? 30;
  const defaultTemplate = options.defaultHarnessTemplate ?? "duya-coding";
  const supervision = options.supervision ?? DEFAULT_SUBAGENT_SUPERVISION;

  const waitAgentTool: ToolDefinition = {
    readOnly: false,
    definition: {
      name: "wait_agent",
      description: "Wait for one child spawned by this turn. The Kernel resumes this turn when the child reports a terminal result; do not poll.",
      inputSchema: { type: "object", properties: { actorId: { type: "string", description: "actorId returned by spawn_agent" } }, required: ["actorId"] },
    },
    async execute(input) {
      return { kind: "suspend", reason: "coding.await_subagent", uiKind: "internal.subagent",
        payload: { actorId: typeof input.actorId === "string" ? input.actorId : null } };
    },
  };

  const spawnAgentTool: ToolDefinition = {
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
          harnessTemplate: {
            type: "string",
            description: `Optional harness template name (default "${defaultTemplate}").`,
          },
          readOnlyWorkspace: {
            type: "boolean",
            description: "Attenuate workspace mounts to read-only (`read_only`) when true.",
          },
          role: {
            type: "string",
            description: "Optional short role label stored in child actor metadata.",
          },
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

      const harnessTemplate =
        typeof input.harnessTemplate === "string" && input.harnessTemplate.trim()
          ? input.harnessTemplate.trim()
          : defaultTemplate;
      const readOnlyWorkspace = input.readOnlyWorkspace === true;
      const role = typeof input.role === "string" && input.role.trim() ? input.role.trim() : undefined;

      try {
        const grants = options.defaultGrants ?? (await ctx.kernel.actors.capabilities()).flatMap(grant => {
          if (grant.policy !== "allow" || grant.revoked_at_ms !== null) return [];
          const { resource_pattern, actions, policy, constraints, expires_at_ms } = grant;
          if (resource_pattern.startsWith("/models/")) return [{ resource_pattern, actions, policy, constraints, expires_at_ms }];
          if (resource_pattern !== "/fs") return [];
          const reads = ["read", "stat", "readdir"].filter(action => actions.includes("*") || actions.includes(action));
          return reads.length ? [{ resource_pattern, actions: reads, policy, constraints, expires_at_ms }] : [];
        });
        const { actorId } = await ctx.spawnAttenuated({
          harnessTemplate,
          mounts: ctx.workspace
            ? ctx.workspace.roots.map(({ path, mode }) => ({
              fromParentPath: path,
              asChildPath: path,
              mode: readOnlyWorkspace ? "read_only" : mode,
            }))
            : buildChildMounts(ctx.mounts, readOnlyWorkspace),
          grants,
          supervision,
          metadata: role ? { role } : {},
          initialMessage: {
            kind: "user_msg",
            delegatedCodingTask: harnessTemplate === defaultTemplate,
            content: [{ type: "text", text: prompt }],
          },
          idempotencyKey: ctx.idempotencyKey,
        });
        return {
          kind: "done",
          ok: true,
          output: { actorId, harnessTemplate },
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
    tools: [spawnAgentTool, waitAgentTool],
  };
}

import type { JsonValue } from "@duya-ai/protocol";
import { isCancelledError, type ToolDefinition, type ToolExecOutcome } from "../shared.js";
import { mountAllows, processDecision } from "./registry.js";

/** Run an executable with an argv array, without passing it through a shell. */
export function createProcessTool(defaultCwd = "/workspace", fixedEnv?: Readonly<Record<string, string>>): ToolDefinition {
  return {
    capability: { kind: "process", mode: "direct" },
    readOnly: false,
    streamOnTrapResume: true,
    definition: {
      name: "process",
      description: "Run an authorized executable with structured arguments.",
      inputSchema: {
        type: "object",
        properties: {
          program: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1 },
        },
        required: ["program", "args"],
      },
    },
    normalizeTrapResult(reply) {
      const output = reply.output as { exit_code?: number | null; timed_out?: boolean } | null;
      return { ok: output?.exit_code === 0 && !output.timed_out, output: reply.output };
    },
    async execute(input, ctx): Promise<ToolExecOutcome> {
      if (typeof input.program !== "string" || !Array.isArray(input.args) ||
          !input.args.every((value) => typeof value === "string")) {
        return { kind: "done", ok: false, output: null, error: "Expected a program and string arguments" };
      }
      const cwd = typeof input.cwd === "string" ? input.cwd : defaultCwd;
      const timeout = typeof input.timeoutMs === "number" ? input.timeoutMs : 60_000;
      if (!mountAllows(ctx.mounts ?? [], ctx.workspace, cwd, false)) {
        return { kind: "done", ok: false, output: null, error: "Working directory is outside the mounted workspace" };
      }
      const grants = await ctx.kernel.actors.capabilities();
      const envCandidates = fixedEnv ? [fixedEnv] : [
        {},
        ...grants.map((grant) => Object.fromEntries(Object.entries(grant.constraints.required_env_vars ?? {})
          .filter((entry): entry is [string, string] => typeof entry[1] === "string"))),
      ];
      const env = envCandidates.find((candidate) =>
        processDecision(grants, input.program as string, input.args as string[], cwd, timeout, Date.now(), candidate) !== "deny");
      if (!env) {
        const now = Date.now();
        const candidates = grants.filter(grant => grant.revoked_at_ms == null &&
          (grant.expires_at_ms == null || grant.expires_at_ms > now) &&
          ["/process", "*"].includes(grant.resource_pattern) && grant.actions.some(action => action === "run" || action === "*"));
        const live = candidates.filter(grant => grant.policy !== "deny");
        const detail = !live.length ? "This session has no active process grant."
          : !live.some(grant => !grant.constraints.allowed_programs || grant.constraints.allowed_programs.includes(input.program as string))
            ? "This executable is outside the allowed programs for this session."
            : "The request does not match the process policy (arguments, workspace, environment, or timeout).";
        return { kind: "done", ok: false, output: null, error: `Process invocation denied. ${detail}` };
      }
      const args = { program: input.program, args: input.args, cwd, timeout_ms: timeout, env };
      try {
        const reply = await ctx.kernel.invoke("/process", "run", args as JsonValue, {
          idempotencyKey: ctx.idempotencyKey,
          onTrap: "return_pending",
          stream: true,
          onStart: ctx.onStart,
          onDelta: ctx.onDelta,
        });
        if (reply.effect_status === "trap_pending" && reply.trap_id) {
          return {
            kind: "trap_pending", callId: reply.call_id, trapId: reply.trap_id,
            idempotencyKey: ctx.idempotencyKey, resource: "/process", action: "run", args,
          };
        }
        const result = reply.output as { exit_code?: number | null; timed_out?: boolean } | null;
        return { kind: "done", callId: reply.call_id, ok: result?.exit_code === 0 && !result.timed_out, output: reply.output };
      } catch (error) {
        if (isCancelledError(error)) throw error;
        return { kind: "done", ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

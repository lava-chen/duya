import { z } from "zod";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import {
  sha256Hex,
  type CoordinatorInboundMessage,
  type ProjectControlState,
  type TaskSpecInput,
  type VerificationRule,
  type WorkerTemplate,
} from "../protocol.js";
import type { CoordinatorPolicy, PolicyAction } from "./types.js";

const VerificationRuleSchema = z.object({
  kind: z.enum(["file_sha256", "file_contains", "path_allowlist", "command_exit_zero"]),
  path: z.string().min(1).optional(),
  expected_sha256: z.string().min(1).optional(),
  expected_substring: z.string().optional(),
  allowed_prefixes: z.array(z.string().min(1)).optional(),
  program: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().min(1).optional(),
});

const LlmTaskSpecSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  title: z.string().min(1).max(200),
  prompt: z.string().min(1).max(16000),
  worker_template: z.enum(["duya-coding", "duya-coordinator-worker", "duya-cli-worker"]).default("duya-coding"),
  depends_on: z.array(z.string().min(1)).default([]),
  allow_process: z.boolean().optional(),
  verify_rules: z.array(VerificationRuleSchema).default([]),
});

const LlmPolicyActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("create_tasks"),
    project_id: z.string().min(1).optional(),
    goal: z.string().min(1).optional(),
    tasks: z.array(LlmTaskSpecSchema).min(1).max(16),
  }),
  z.object({
    kind: z.literal("cancel_task"),
    task_ids: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    kind: z.literal("reply_user"),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal("ask_human"),
    question: z.string().min(1),
    options: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    kind: z.literal("update_memory"),
    notes: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    kind: z.literal("resolve_conflict"),
    task_id: z.string().min(1),
    decision: z.enum(["accept_existing", "retry", "abort"]),
    note: z.string().optional(),
  }),
]);

export const LlmPolicyOutputSchema = z.object({
  actions: z.array(LlmPolicyActionSchema).min(1).max(16),
});

export type LlmPolicyOutput = z.infer<typeof LlmPolicyOutputSchema>;

export interface LlmPolicyOptions {
  kernel: Pick<HarnessConnection, "invoke">;
  modelProfile?: string;
  maxRetries?: number;
  allowedWorkerTemplates?: readonly WorkerTemplate[];
}

function extractTextFromModelOutput(output: JsonValue): string {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return "";
  const rec = output as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    return rec.content
      .flatMap((block) => {
        if (!block || typeof block !== "object" || Array.isArray(block)) return [];
        const b = block as Record<string, unknown>;
        return b.type === "text" && typeof b.text === "string" ? [b.text] : [];
      })
      .join("\n")
      .trim();
  }
  if (typeof rec.text === "string") return rec.text.trim();
  return "";
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function summarizeStateForModel(state: ProjectControlState | null): Record<string, unknown> {
  if (!state) return { initialized: false };
  return {
    initialized: true,
    project_id: state.project_id,
    goal: state.goal,
    phase: state.phase,
    wave: state.wave,
    pending_human_question: state.pending_human_question ?? null,
    recent_turns: state.recent_turns ?? [],
    tasks: Object.values(state.tasks).map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      worker_template: t.worker_template,
      depends_on: t.depends_on,
      attempt: `${t.active_attempt}/${t.max_attempts}`,
      worktree_path: t.worktree_path ?? null,
      last_error: t.last_error ?? null,
      summary: t.last_receipt?.summary ?? null,
      changed_files: t.diff_summary?.changed_files ?? [],
      diff_stat: t.diff_summary?.diff_stat ?? null,
    })),
  };
}

function mapLlmOutputToPolicyActions(
  state: ProjectControlState | null,
  parsed: LlmPolicyOutput,
  fallbackProjectId: string,
  fallbackGoal: string,
): PolicyAction[] {
  const out: PolicyAction[] = [];
  let hasInitialized = state !== null;

  for (const act of parsed.actions) {
    switch (act.kind) {
      case "create_tasks": {
        const specs: TaskSpecInput[] = act.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          prompt: t.prompt,
          worker_template: t.worker_template,
          depends_on: t.depends_on,
          allow_process: t.allow_process,
          verify_rules: t.verify_rules as VerificationRule[],
        }));
        if (!hasInitialized) {
          hasInitialized = true;
          out.push({
            kind: "init_project",
            project_id: act.project_id ?? fallbackProjectId,
            goal: act.goal ?? fallbackGoal,
            tasks: specs,
          });
        } else {
          out.push({ kind: "add_tasks", tasks: specs });
        }
        break;
      }
      case "cancel_task":
        out.push({ kind: "cancel_tasks", task_ids: act.task_ids });
        break;
      case "reply_user":
        out.push({ kind: "reply_user", message: act.message });
        break;
      case "ask_human":
        out.push({ kind: "ask_human", question: act.question, options: act.options });
        break;
      case "update_memory":
        out.push({ kind: "update_memory", notes: act.notes });
        break;
      case "resolve_conflict":
        out.push({
          kind: "resolve_task",
          task_id: act.task_id,
          decision: act.decision,
          note: act.note,
        });
        break;
    }
  }
  return out;
}

const SYSTEM_PROMPT = [
  "You are the Duya Project Coordinator (a conversational Tech Lead).",
  "You NEVER edit repository code directly. Instead, you decide high-level structured actions.",
  "Always respond with a single strict JSON object matching:",
  '{"actions": [ ... ]}',
  "Supported action kinds:",
  '- {"kind":"create_tasks","project_id"?:string,"goal"?:string,"tasks":[{"id":string,"title":string,"prompt":string,"worker_template":"duya-coding","depends_on"?:string[],"allow_process"?:boolean,"verify_rules"?:[]}]}',
  '- {"kind":"cancel_task","task_ids":string[]}',
  '- {"kind":"reply_user","message":string}',
  '- {"kind":"ask_human","question":string,"options"?:string[]}',
  '- {"kind":"update_memory","notes":string[]}',
  '- {"kind":"resolve_conflict","task_id":string,"decision":"accept_existing"|"retry"|"abort","note"?:string}',
  "Rules:",
  "1. Output ONLY valid JSON (no prose outside JSON).",
  "2. When decomposing user goals, create parallel independent duya-coding tasks where possible with clear prompts.",
  "3. When reporting completed tasks, summarize results clearly with reply_user and distill durable repo conventions or findings with update_memory.",
].join("\n");

/**
 * Model-backed conversational Tech Lead policy.
 * Calls the Kernel `/models/*` resource, strictly validates output against Zod,
 * performs bounded corrective retries on invalid JSON/schema, and degrades safely.
 */
export class LlmPolicy implements CoordinatorPolicy {
  private readonly kernel: Pick<HarnessConnection, "invoke">;
  private readonly modelResource: string;
  private readonly maxRetries: number;
  private callSeq = 0;

  constructor(options: LlmPolicyOptions) {
    this.kernel = options.kernel;
    const profile = options.modelProfile ?? "default";
    this.modelResource = profile.startsWith("/models/") ? profile : `/models/${profile}`;
    this.maxRetries = options.maxRetries ?? 2;
  }

  async decide(
    state: ProjectControlState | null,
    memory: string,
    event: CoordinatorInboundMessage,
  ): Promise<PolicyAction[]> {
    // Explicit human resolution always applies deterministically without model interference.
    if (event.kind === "project.resolve") {
      return [
        {
          kind: "resolve_task",
          task_id: event.task_id,
          decision: event.decision,
          note: event.note,
          updated_actions: event.updated_actions,
          updated_verify_rules: event.updated_verify_rules,
        },
        {
          kind: "reply_user",
          message: `Applied resolution '${event.decision}' for task ${event.task_id}.`,
        },
      ];
    }

    // Explicit structured project.start with pre-defined tasks applies deterministically.
    if (event.kind === "project.start" && event.tasks.length > 0) {
      return [
        {
          kind: "init_project",
          project_id: event.project_id,
          goal: event.goal,
          tasks: event.tasks,
          memory_notes: event.memory_notes,
        },
        {
          kind: "reply_user",
          message: `Project ${event.project_id} initialized with ${event.tasks.length} task(s).`,
        },
      ];
    }

    // Ignore low-level progress pings.
    if (event.kind === "task.progress") {
      return [];
    }

    const userContext = JSON.stringify(
      {
        state: summarizeStateForModel(state),
        shared_memory: memory.slice(0, 4000),
        event,
      },
      null,
      2,
    );

    const messages: Array<{ role: "user" | "assistant"; content: Array<{ type: "text"; text: string }> }> = [
      { role: "user", content: [{ type: "text", text: userContext }] },
    ];

    const eventDigest = sha256Hex(userContext).slice(0, 10);
    let lastError = "Unknown policy error";
    let attempts = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      this.callSeq += 1;
      attempts += 1;
      const idempotencyKey = `policy:${state?.project_id ?? "init"}:${event.kind}:${eventDigest}:a${attempt}:c${this.callSeq}`;
      let rawText = "";
      try {
        const reply = await this.kernel.invoke(
          this.modelResource,
          "complete",
          {
            system: SYSTEM_PROMPT,
            messages,
            maxTokens: 2048,
          } as unknown as JsonValue,
          {
            idempotencyKey,
            sideEffect: false,
            stream: false,
          },
        );
        rawText = extractTextFromModelOutput(reply.output);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        break;
      }

      try {
        const cleaned = stripJsonFences(rawText);
        const parsedJson: unknown = JSON.parse(cleaned);
        const validated = LlmPolicyOutputSchema.safeParse(parsedJson);
        if (validated.success) {
          const fallbackProjectId =
            event.kind === "project.start" ? event.project_id : state?.project_id ?? "project";
          const fallbackGoal =
            event.kind === "project.start"
              ? event.goal
              : event.kind === "project.message" && event.text
                ? event.text
                : state?.goal ?? "Project";
          return mapLlmOutputToPolicyActions(state, validated.data, fallbackProjectId, fallbackGoal);
        }
        lastError = validated.error.issues
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ");
      } catch (err) {
        lastError = `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (attempt < this.maxRetries) {
        messages.push({ role: "assistant", content: [{ type: "text", text: rawText || "(empty)" }] });
        messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `Your previous response failed strict schema validation (${lastError}). Reply ONLY with valid JSON matching {"actions":[...]}.`,
            },
          ],
        });
      }
    }

    // Bounded retries exhausted: degrade safely without crashing or mutating state.
    return [
      {
        kind: "reply_user",
        message: `Unable to plan next action after ${attempts} model attempt(s): ${lastError}`,
      },
    ];
  }
}

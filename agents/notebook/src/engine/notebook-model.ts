import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { GrantSpec, JsonValue } from "@duya-ai/protocol";
import { z } from "zod";
import { NotebookModelProfileIdSchema } from "../protocol.js";
import { FAST_MODEL_TIMEOUT_MS, SLOW_MODEL_TIMEOUT_MS } from "./review-policy.js";

export const NOTEBOOK_MODELS = { fast: "notebook-fast", slow: "notebook-slow" } as const;
export type NotebookTrack = keyof typeof NOTEBOOK_MODELS;

export type NotebookModelSelection = Readonly<Record<NotebookTrack, string>>;

function modelResource(profile: string): string {
  return `/models/${NotebookModelProfileIdSchema.parse(profile)}`;
}

export function notebookModelGrants(models: NotebookModelSelection = NOTEBOOK_MODELS): GrantSpec[] {
  return [...new Set(Object.values(models))].map(profile => ({
    resource_pattern: modelResource(profile), actions: ["complete"], policy: "allow", expires_at_ms: null,
    constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
  }));
}

const response = z.object({ content: z.array(z.unknown()) });
const toolResult = z.object({ type: z.literal("tool_use"), name: z.literal("submit_review"), input: z.unknown() });
const editToolResult = z.object({ type: z.literal("tool_use"), name: z.literal("submit_edit"), input: z.unknown() });

export async function requestNotebookSelectionEdit(
  conn: Pick<HarnessConnection, "invoke">,
  input: { system: string; text: string; schema: Record<string, unknown> },
  signal: AbortSignal,
  requestId: string = crypto.randomUUID(),
  modelProfile: string = NOTEBOOK_MODELS.slow,
): Promise<unknown> {
  const reply = await conn.invoke(modelResource(modelProfile), "complete", {
    system: input.system,
    messages: [{ role: "user", content: [{ type: "text", text: input.text }] }],
    tools: [{
      name: "submit_edit",
      description: "Return the edited replacement for the selected text and a concise summary; does not write to the document.",
      inputSchema: input.schema,
    }],
    toolChoice: { name: "submit_edit" },
    parallelToolCalls: false,
    maxTokens: 4096,
  } as JsonValue, {
    stream: false,
    sideEffect: false,
    idempotencyKey: `notebook-selection-edit:${requestId}`,
    timeoutMs: SLOW_MODEL_TIMEOUT_MS,
    signal,
  });
  const content = response.parse(reply.output).content;
  const calls = content.filter(block => block && typeof block === "object" && "type" in block && block.type === "tool_use");
  if (calls.length !== 1) throw new Error("Expected one Notebook selection edit result");
  return editToolResult.parse(calls[0]).input;
}

export async function requestNotebookReview(
  conn: Pick<HarnessConnection, "invoke">,
  track: NotebookTrack,
  input: { system: string; text: string; prefix?: string; schema: Record<string, unknown> },
  signal: AbortSignal,
  requestId: string = crypto.randomUUID(),
  modelProfile: string = NOTEBOOK_MODELS[track],
): Promise<unknown> {
  const reply = await conn.invoke(modelResource(modelProfile), "complete", {
    system: track === "slow" ? [{ text: input.system, cacheHint: "prefix_boundary" }] : input.system,
    messages: [{ role: "user", content: [
      ...(input.prefix ? [{ type: "text", text: input.prefix, cacheHint: "prefix_boundary" }] : []),
      { type: "text", text: input.text },
    ] }],
    tools: [{ name: "submit_review", description: "Return the review as structured data; does not write to the document.", inputSchema: input.schema }],
    toolChoice: { name: "submit_review" }, parallelToolCalls: false,
    maxTokens: track === "fast" ? 640 : 3200,
  } as JsonValue, { stream: false, sideEffect: false, idempotencyKey: `notebook-audit:${requestId}`,
    timeoutMs: track === "fast" ? FAST_MODEL_TIMEOUT_MS : SLOW_MODEL_TIMEOUT_MS, signal });
  const content = response.parse(reply.output).content;
  const calls = content.filter(block => block && typeof block === "object" && "type" in block && block.type === "tool_use");
  if (calls.length !== 1) throw new Error("Expected one Notebook review result");
  return toolResult.parse(calls[0]).input;
}

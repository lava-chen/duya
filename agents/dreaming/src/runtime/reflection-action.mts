import { fields, sourceRef } from "../model.mts";

/** Validate the model's command envelope before invoking the trusted provider.
 * The provider still verifies the workspace, evidence and every claim. */
export function parseReflectionAction(output: unknown): Record<string, unknown> | undefined {
  const blocks = fields(output, "model response").content;
  if (!Array.isArray(blocks)) throw new Error("Missing reflection model text");
  const body = blocks.map(block => block?.type === "text" && typeof block.text === "string" ? block.text : "").join("");
  if (Buffer.byteLength(body) > 6400) throw new Error("Reflection tool payload exceeds budget");
  const text = body.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/,"$1");
  try {
    const action = fields(JSON.parse(text), "reflection action");
    if (action.action === "read") return { action: "read", ...sourceRef(action) };
    if (action.action === "search" || action.action === "notes") {
      if (typeof action.query === "string" && action.query.trim() && Buffer.byteLength(action.query) <= 160)
        return { action: action.action, query: action.query };
    } else if (action.action === "finish" && Array.isArray(action.claims)) {
      return { action: "finish", claims: action.claims };
    }
  } catch { /* Let the worker request a corrected response once. */ }
}

export const MEMORY_READ_CONTRACT = "duya.memory.read/v1";
export const MEMORY_PROPOSE_CONTRACT = "duya.memory.propose/v1";
export const MEMORY_TRACE_CONTRACT = "duya.memory.trace/v1";

const string = { type: "string", minLength: 1, maxLength: 4096 };
const identifier = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$" };
const integer = { type: "integer", minimum: 0 };
const array = (items, maxItems = 100) => ({ type: "array", items, maxItems });
const object = (properties, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const ref = object({ session_id: identifier, entry_id: identifier });
const note = object({
  entry_id: identifier, key: identifier, category: { enum: ["convention", "pitfall", "status"] },
  value: string, observed_at: nullable(string), author_kind: { enum: ["dream", "user"] },
  evidence_refs: array(ref),
});
const version = { version: string, revocation_epoch: integer };
const binding = object({
  binding_id: identifier, scope: object({ kind: identifier, id: identifier }),
  actions: array({ enum: ["startup", "wiki", "page", "note", "trace", "propose"] }, 6), revocation_epoch: integer,
}, ["binding_id", "scope", "actions"]);
const query = { type: "string", maxLength: 512 };
const routed = properties => object({ binding_id: identifier, ...properties });
const result = properties => object({ ...version, ...properties });

const actionSchemas = {
  bindings: { input: object({}), output: object({ bindings: array(binding) }) },
  startup: { input: object({ binding_id: identifier, max_bytes: { type: "integer", minimum: 1, maximum: 4096 } }, ["binding_id"]),
    output: result({ summary: { type: "string", maxLength: 4096 } }) },
  wiki: { input: routed({ query }), output: result({ pages: array(object({ topic: identifier, note_count: integer, hits: integer }), 50) }) },
  page: { input: routed({ topic: identifier }), output: nullable(result({ topic: identifier, notes: array(note, 50),
    synthesis: array(note, 50), semantic_links: array(identifier, 12),
    links: array(object({ topic: identifier, shared_sessions: integer }), 12), next_offset: nullable(integer) })) },
  note: { input: routed({ entry_id: identifier }), output: nullable(result({ note })) },
  trace: { input: routed({ query: { ...query, minLength: 1 } }), output: object({ matches: array(object({ ...ref.properties,
    observed_at: nullable(string), text: string, score: integer }), 12) }) },
  propose: { input: routed({ key: identifier, category: { enum: ["convention", "pitfall", "status"] },
    value: string, session_id: identifier, entry_id: identifier, quote: string }),
    output: object({ candidate_id: identifier, staging: { const: "awaiting_operator_review" } }) },
};

// Input shapes are closed; outputs permit additive, backward-compatible fields.
function openOutput(value) {
  if (Array.isArray(value)) return value.map(openOutput);
  if (!value || typeof value !== "object") return value;
  const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, openOutput(item)]));
  if (result.type === "object") result.additionalProperties = true;
  return result;
}
export const MEMORY_ACTION_SCHEMAS = Object.fromEntries(Object.entries(actionSchemas).map(([action, schema]) =>
  [action, { input: schema.input, output: openOutput(schema.output) }]));

export const SESSION_EVIDENCE_SCHEMA = object({
  format: { const: "duya.session-evidence/v1" }, harness_id: identifier, actor_id: identifier,
  session_id: identifier, project_scope: identifier, watermark: integer,
  redaction: object({ policy: identifier, redactions: integer }),
  turns: array(object({ turn_id: identifier, complete: { const: true },
    entries: array(object({ entry_id: identifier, entry_seq: integer, text: string }), 10000) }), 10000),
});

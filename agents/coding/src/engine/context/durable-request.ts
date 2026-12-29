import { createHash, randomUUID } from "node:crypto";
import type { ModelCompleteRequest, ModelCompleteResponse } from "@duya/ai/schema";
import type { JsonValue, ResourceDescriptor, StateEntryRecord } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import type { CodingRequestContext } from "../../wire/conversation.js";
import type { DraftEntryInput, RuntimeHandle } from "../extensions/types.js";

import { CONTEXT_CONTENT, CONTEXT_VERSION, MODEL_REQUEST, MODEL_RESPONSE } from "../../wire/model-context.js";

export { CONTEXT_CONTENT, CONTEXT_VERSION, MODEL_REQUEST, MODEL_RESPONSE };

type Runtime = RuntimeHandle<CodingControlState>;
type Reference = string;

export interface ContextBase {
  revision: string;
  global: string;
  session: string;
  sessionSuffix?: string;
}

export interface ContextVersion {
  v: 1;
  harness: string;
  promptRevision: string;
  base: Reference;
  previous: string | null;
  changes: Array<{ source: string; operation: "add" | "replace" | "remove"; content?: Reference }>;
  sources: Record<string, Reference>;
}

interface OriginalBlock { hash: Reference; entryId: string; blockIndex: number }
interface MessageParts { envelope: Reference; content: Array<Reference | OriginalBlock> }

interface RequestParts {
  parameters: Reference;
  system?: Reference | Reference[];
  messageGroups: Reference[];
  tools?: Reference[];
}

// Stable groups share unchanged message topology across successive requests.
const MESSAGE_GROUP_SIZE = 16;

export interface DurableModelRequest {
  v: 1;
  actorId: string;
  requestId: string;
  idempotencyKey: string;
  turnId: string | null;
  purpose: "turn" | "compaction" | "staged_compaction";
  profile: string;
  stream: boolean;
  accessFingerprint: string;
  sourceHead: string | null;
  compactionAnchor: string | null;
  observationMask: string | null;
  contextVersion: string | null;
  sourceEntries?: string[];
  slot?: string;
  modelBinding?: string;
  workspaceSources?: { rules: string[]; skills: string[] };
  requiredTools?: string[];
  parts: RequestParts;
  hash: string;
  estimates: CodingRequestContext;
}

type EntryIndex = {
  entries: readonly StateEntryRecord[];
  position: number;
  byId: Map<string, StateEntryRecord>;
  byHash: Map<string, string>;
  originals: Map<Reference, OriginalBlock>;
  bySlot: Map<string, DurableModelRequest>;
};
const indexes = new WeakMap<Runtime, EntryIndex>();

export function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function json(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Invalid durable model context value");
  return encoded;
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  const data = fields(value);
  return data ? Object.fromEntries(Object.keys(data).sort().map(key => [key, ordered(data[key])])) : value;
}

/**
 * Single-pass equivalent of `ordered(JSON.parse(JSON.stringify(value)))`.
 * Preserves exact JSON serialization semantics (toJSON, boxed primitives,
 * NaN/Infinity/-0, undefined/function/symbol filtering) with sorted keys.
 */
export function normalizeJsonValue(value: unknown, key = "", ancestors: Set<object> = new Set()): unknown {
  let current = value;
  if (current !== null && typeof current === "object" && typeof (current as { toJSON?: unknown }).toJSON === "function") {
    current = (current as { toJSON: (propKey: string) => unknown }).toJSON(key);
  }
  if (current === null) return null;
  if (current instanceof Number) current = Number(current);
  else if (current instanceof String) current = String(current);
  else if (current instanceof Boolean) current = current.valueOf();
  const kind = typeof current;
  if (kind === "number") return Number.isFinite(current) ? (Object.is(current, -0) ? 0 : current) : null;
  if (kind === "string" || kind === "boolean") return current;
  if (kind === "undefined" || kind === "function" || kind === "symbol") return undefined;
  if (kind === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
  const obj = current as object;
  if (ancestors.has(obj)) throw new TypeError("Converting circular structure to JSON");
  ancestors.add(obj);
  try {
    if (Array.isArray(current)) {
      const result = new Array<unknown>(current.length);
      for (let i = 0; i < current.length; i++) {
        const item = normalizeJsonValue(current[i], String(i), ancestors);
        result[i] = item === undefined ? null : item;
      }
      return result;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const result: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const prop = keys[i]!;
      const propValue = normalizeJsonValue(record[prop], prop, ancestors);
      if (propValue === undefined) continue;
      if (prop === "__proto__") {
        // Avoid invoking the Object.prototype.__proto__ setter so own data properties survive.
        Object.defineProperty(result, prop, {
          value: propValue,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        result[prop] = propValue;
      }
    }
    return result;
  } finally {
    ancestors.delete(obj);
  }
}

function fields(data: unknown): Record<string, unknown> | undefined {
  return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
}

function collectContent(
  entry: StateEntryRecord, byHash: Map<string, string>, originals?: Map<Reference, OriginalBlock>,
): void {
  const data = fields(entry.data);
  if (entry.kind === CONTEXT_CONTENT && typeof data?.hash === "string" && typeof data.json === "string") {
    byHash.set(data.hash, data.json);
  } else if ((entry.kind === "conversation.user_msg" || entry.kind === "conversation.assistant_turn") &&
    Array.isArray(data?.content)) {
    data.content.forEach((block, blockIndex) => {
      const encoded = json(ordered(block));
      const hash = hashText(encoded);
      byHash.set(hash, encoded);
      if (originals && !originals.has(hash)) originals.set(hash, { hash, entryId: entry.entry_id, blockIndex });
    });
  }
}

function index(rt: Runtime): EntryIndex {
  const entries = rt.entries;
  let result = indexes.get(rt);
  if (!result || result.entries !== entries || result.position > entries.length) {
    result = { entries, position: 0, byId: new Map(), byHash: new Map(), originals: new Map(), bySlot: new Map() };
    indexes.set(rt, result);
  }
  for (; result.position < entries.length; result.position++) {
    const entry = entries[result.position]!;
    result.byId.set(entry.entry_id, entry);
    collectContent(entry, result.byHash, result.originals);
    if (entry.kind === MODEL_REQUEST) {
      const record = entry.data as unknown as DurableModelRequest;
      if (record.slot && record.actorId === rt.actorId) result.bySlot.set(record.slot, record);
    }
  }
  return result;
}

function read<T>(byHash: ReadonlyMap<Reference, string>, hash: Reference): T {
  const value = byHash.get(hash);
  if (value === undefined || hashText(value) !== hash) throw new Error("Missing or corrupt durable model context content");
  return JSON.parse(value) as T;
}

function writer(existing: ReadonlyMap<Reference, string>) {
  const appendEntries: DraftEntryInput[] = [];
  const newContent = new Set<Reference>();
  function putEncoded(value: unknown): { hash: Reference; encoded: string } {
    // Preserve schema property order across the Kernel's JSON round-trip.
    const encoded = json(value);
    const hash = hashText(encoded);
    if (!existing.has(hash) && !newContent.has(hash)) {
      newContent.add(hash);
      appendEntries.push({ kind: CONTEXT_CONTENT, data: { hash, json: encoded } });
    }
    return { hash, encoded };
  }
  function put(value: unknown): Reference {
    return putEncoded(value).hash;
  }
  return { appendEntries, put, putEncoded };
}

export function getContextBase(rt: Runtime, current: ContextBase): ContextBase {
  const id = rt.state.modelContextVersion;
  if (!id) return current;
  const { byId, byHash } = index(rt);
  const entry = byId.get(id);
  if (entry?.kind !== CONTEXT_VERSION) throw new Error("Missing durable Coding context version");
  const version = entry.data as unknown as ContextVersion;
  const saved = read<ContextBase>(byHash, version.base);
  return saved.revision === current.revision ? saved : current;
}

function updateObjectWithFields(hasher: ReturnType<typeof createHash>, baseObjectJson: string, append: () => void): void {
  if (baseObjectJson === "{}") {
    hasher.update("{");
    append();
    hasher.update("}");
  } else {
    hasher.update(baseObjectJson.slice(0, -1));
    hasher.update(",");
    append();
    hasher.update("}");
  }
}

function splitRequest(
  request: ModelCompleteRequest,
  put: (value: unknown) => Reference,
  putEncoded: (value: unknown) => { hash: Reference; encoded: string },
  originals: ReadonlyMap<Reference, OriginalBlock>,
): { parts: RequestParts; hash: string } {
  const { system, messages, tools, ...parameters } = request;
  const encodedParams = putEncoded(parameters);
  const encodedSystem = system === undefined
    ? undefined
    : Array.isArray(system)
      ? system.map(putEncoded)
      : putEncoded(system);
  const messageGroups: Reference[] = [];
  const messageJsonParts: Array<{ envelope: string; content: string[] }> = [];
  for (let start = 0; start < messages.length; start += MESSAGE_GROUP_SIZE) {
    messageGroups.push(put(messages.slice(start, start + MESSAGE_GROUP_SIZE)
      .map(({ content, ...envelope }) => {
        const encodedEnvelope = putEncoded(envelope);
        const contentJsons: string[] = [];
        const contentRefs = content.map(block => {
          const encodedBlock = putEncoded(block);
          contentJsons.push(encodedBlock.encoded);
          return originals.get(encodedBlock.hash) ?? encodedBlock.hash;
        });
        messageJsonParts.push({ envelope: encodedEnvelope.encoded, content: contentJsons });
        return {
          envelope: encodedEnvelope.hash,
          content: contentRefs,
        };
      })));
  }
  const encodedTools = tools === undefined ? undefined : tools.map(putEncoded);
  // Hash the exact serialized request by streaming pre-encoded part strings so we never
  // stringify every tool, system block, and message twice.
  const hasher = createHash("sha256");
  updateObjectWithFields(hasher, encodedParams.encoded, () => {
    if (encodedSystem !== undefined) {
      hasher.update('"system":');
      if (Array.isArray(encodedSystem)) {
        hasher.update("[");
        for (let i = 0; i < encodedSystem.length; i++) {
          if (i > 0) hasher.update(",");
          hasher.update(encodedSystem[i]!.encoded);
        }
        hasher.update("]");
      } else {
        hasher.update(encodedSystem.encoded);
      }
      hasher.update(",");
    }
    hasher.update('"messages":[');
    for (let i = 0; i < messageJsonParts.length; i++) {
      if (i > 0) hasher.update(",");
      const part = messageJsonParts[i]!;
      updateObjectWithFields(hasher, part.envelope, () => {
        hasher.update('"content":[');
        for (let j = 0; j < part.content.length; j++) {
          if (j > 0) hasher.update(",");
          hasher.update(part.content[j]!);
        }
        hasher.update("]");
      });
    }
    hasher.update("]");
    if (encodedTools !== undefined) {
      hasher.update(',"tools":[');
      for (let i = 0; i < encodedTools.length; i++) {
        if (i > 0) hasher.update(",");
        hasher.update(encodedTools[i]!.encoded);
      }
      hasher.update("]");
    }
  });
  return {
    parts: {
      parameters: encodedParams.hash,
      ...(encodedSystem !== undefined
        ? { system: Array.isArray(encodedSystem) ? encodedSystem.map(item => item.hash) : encodedSystem.hash }
        : {}),
      messageGroups,
      ...(encodedTools !== undefined ? { tools: encodedTools.map(item => item.hash) } : {}),
    },
    hash: hasher.digest("hex"),
  };
}

function assembleRequest(parts: RequestParts, get: <T>(hash: string) => T): ModelCompleteRequest {
  return {
    ...get<Omit<ModelCompleteRequest, "system" | "messages" | "tools">>(parts.parameters),
    ...(parts.system !== undefined ? {
      system: Array.isArray(parts.system) ? parts.system.map(hash => get(hash)) : get<string>(parts.system),
    } : {}),
    messages: parts.messageGroups.flatMap(group => get<MessageParts[]>(group)).map(({ content, envelope }) => ({
      ...get<Omit<ModelCompleteRequest["messages"][number], "content">>(envelope),
      content: content.map(ref => get(typeof ref === "string" ? ref : ref.hash)),
    })),
    ...(parts.tools !== undefined ? { tools: parts.tools.map(hash => get(hash)) } : {}),
  };
}

function normalizeRequest(request: ModelCompleteRequest): ModelCompleteRequest {
  // The Kernel transports JSON objects in key order. Normalize once so unchanged
  // conversation blocks can reference their original Entries across a restart.
  const normalized = normalizeJsonValue(request) as ModelCompleteRequest | undefined;
  if (!normalized || typeof normalized !== "object") {
    throw new Error("Invalid durable model context value");
  }
  const { system, messages, tools, ...parameters } = normalized;
  return {
    ...parameters,
    ...(system !== undefined ? { system } : {}),
    messages: messages.map(({ content, ...envelope }) => ({ ...envelope, content })),
    ...(tools !== undefined ? { tools } : {}),
  };
}

export function rebuildModelRequest(
  entries: readonly StateEntryRecord[], record: DurableModelRequest,
): ModelCompleteRequest {
  const byHash = new Map<string, string>();
  for (const entry of entries) collectContent(entry, byHash);
  return verifyRequest(byHash, record);
}

function verifyRequest(byHash: ReadonlyMap<string, string>, record: DurableModelRequest): ModelCompleteRequest {
  if (record.v !== 1) throw new Error("Unsupported durable model request version");
  const request = assembleRequest(record.parts, hash => read(byHash, hash));
  if (hashText(json(request)) !== record.hash) throw new Error("Durable model request hash mismatch");
  return request;
}

export function pendingModelRequest(rt: Runtime): DurableModelRequest | undefined {
  const id = rt.state.pendingModelRequest;
  if (!id) return undefined;
  const entry = index(rt).byId.get(id);
  if (entry?.kind !== MODEL_REQUEST) throw new Error("Missing pending durable model request");
  const record = entry.data as unknown as DurableModelRequest;
  if (record.actorId !== rt.actorId) return undefined;
  if (record.requestId !== id || record.turnId !== rt.state.activeTurnId || record.purpose !== "turn") {
    throw new Error("Pending durable model request belongs to a different Coding turn");
  }
  return record;
}

export function requireModelRequestAccess(record: DurableModelRequest, accessFingerprint: string, binding?: string): void {
  if (record.accessFingerprint !== accessFingerprint || record.modelBinding !== binding) {
    throw Object.assign(new Error("Access or provider binding changed while the model request was outstanding"),
      { code: "MODEL_REQUEST_ACCESS_CHANGED" });
  }
}

export function resumeModelRequest(
  rt: Runtime, record: DurableModelRequest, accessFingerprint: string, binding?: string,
): ModelCompleteRequest {
  requireModelRequestAccess(record, accessFingerprint, binding);
  return verifyRequest(index(rt).byHash, record);
}

interface RecordOptions {
  profile: string;
  accessFingerprint: string;
  stream: boolean;
  purpose: DurableModelRequest["purpose"];
  estimates: CodingRequestContext;
  sourceEntries?: string[];
  slot?: string;
  modelBinding?: string;
  isMcp?: (name: string) => boolean;
  workspaceSources?: DurableModelRequest["workspaceSources"];
  requiredTools?: string[];
  controlState?: CodingControlState;
  prependEntries?: DraftEntryInput[];
  context?: {
    base: ContextBase;
    sources: Record<string, unknown>;
  };
}

export async function persistModelRequest(
  rt: Runtime, input: ModelCompleteRequest, options: RecordOptions,
): Promise<{ record: DurableModelRequest; request: ModelCompleteRequest }> {
  const request = normalizeRequest(input);
  const { byId, byHash, originals } = index(rt);
  const { put, putEncoded, appendEntries } = writer(byHash);
  const head = rt.headEntryId;
  const baseState = options.controlState ?? rt.state;
  const { parts, hash } = splitRequest(request, put, putEncoded, originals);
  let contextVersion = baseState.modelContextVersion ?? null;
  if (options.context) {
    const previous = contextVersion ? byId.get(contextVersion) : undefined;
    const prior = previous?.data as unknown as ContextVersion | undefined;
    const base = put(options.context.base);
    const sources = Object.fromEntries(Object.entries(options.context.sources).map(([source, value]) => [source, put(ordered(value))]));
    if (parts.tools?.length) {
      const tools: string[] = [];
      const mcpTools: string[] = [];
      request.tools?.forEach((tool, index) => {
        (options.isMcp?.(tool.name) ? mcpTools : tools).push(parts.tools![index]!);
      });
      if (tools.length) sources.tools = put(tools);
      if (mcpTools.length) sources.mcpTools = put(mcpTools);
    }
    const changes: ContextVersion["changes"] = [];
    for (const source of new Set([...Object.keys(prior?.sources ?? {}), ...Object.keys(sources)])) {
      const before = prior?.sources[source];
      const after = sources[source];
      if (before === after) continue;
      changes.push(after === undefined ? { source, operation: "remove" }
        : { source, operation: before === undefined ? "add" : "replace", content: after });
    }
    if (!prior || base !== prior.base || changes.length) {
      const data: ContextVersion = {
        v: 1, harness: baseState.protocol, promptRevision: options.context.base.revision,
        base, previous: contextVersion, changes, sources,
      };
      contextVersion = `e_${randomUUID()}`;
      appendEntries.push({ entryId: contextVersion, kind: CONTEXT_VERSION, data: data as unknown as JsonValue });
    }
  }
  const requestId = `e_${randomUUID()}`;
  const record: DurableModelRequest = {
    v: 1,
    actorId: rt.actorId,
    requestId,
    idempotencyKey: `coding-model:${requestId}`,
    turnId: baseState.activeTurnId,
    purpose: options.purpose,
    profile: options.profile,
    stream: options.stream,
    accessFingerprint: options.accessFingerprint,
    sourceHead: head,
    compactionAnchor: baseState.compactionAnchorId ?? null,
    observationMask: baseState.observationMaskBeforeEntryId ?? null,
    contextVersion,
    ...(options.sourceEntries ? { sourceEntries: options.sourceEntries } : {}),
    ...(options.slot ? { slot: options.slot } : {}),
    ...(options.modelBinding ? { modelBinding: options.modelBinding } : {}),
    ...(options.workspaceSources ? { workspaceSources: options.workspaceSources } : {}),
    ...(options.requiredTools?.length ? { requiredTools: options.requiredTools } : {}),
    parts,
    hash,
    estimates: options.estimates,
  };
  appendEntries.push({ entryId: requestId, kind: MODEL_REQUEST, data: record as unknown as JsonValue });
  const allEntries = options.prependEntries?.length
    ? [...options.prependEntries, ...appendEntries]
    : appendEntries;
  const nextControlState = options.purpose === "turn"
    ? { ...baseState, modelContextVersion: contextVersion, pendingModelRequest: requestId }
    : options.controlState;
  await rt.commit({
    expectedHeadId: head,
    ...(nextControlState ? { controlState: nextControlState } : {}),
    appendEntries: allEntries,
  });
  const persisted = index(rt);
  const entry = persisted.byId.get(requestId);
  const saved = entry?.data as unknown as DurableModelRequest | undefined;
  if (entry?.kind !== MODEL_REQUEST || saved?.hash !== record.hash ||
      saved.idempotencyKey !== record.idempotencyKey || saved.actorId !== rt.actorId) {
    throw new Error("Durable model request did not survive commit");
  }
  return { record: saved, request };
}

export function findCompactionRequest(rt: Runtime, slot: string): DurableModelRequest | undefined {
  return index(rt).bySlot.get(slot);
}

export async function modelBinding(
  rt: Runtime,
  profile: string,
  preFetchedResources?: readonly ResourceDescriptor[],
): Promise<string | undefined> {
  const resource = profile.startsWith("/models/") ? profile : `/models/${profile}`;
  const available = preFetchedResources ?? (await rt.resources?.list(resource).catch(() => []) ?? []);
  const match = available.find(descriptor => descriptor.resource === resource && descriptor.action === "complete");
  const binding = fields(match?.args_schema)?.["x-duya-model-binding"];
  return typeof binding === "string" ? binding : match?.description ?? undefined;
}

export async function modelAccessFingerprint(rt: Runtime, grants?: Awaited<ReturnType<Runtime["kernel"]["actors"]["capabilities"]>>) {
  const current = grants ?? await rt.kernel.actors.capabilities();
  const now = Date.now();
  const active = current.filter(grant =>
    grant.revoked_at_ms == null && (grant.expires_at_ms == null || grant.expires_at_ms > now));
  return hashText(json(ordered([active, rt.mounts ?? [], rt.workspace ?? null])));
}

export function modelResponseEntry(record: DurableModelRequest, callId: string, response: ModelCompleteResponse): DraftEntryInput {
  return { kind: MODEL_RESPONSE, data: {
    requestId: record.requestId,
    callId,
    stopReason: response.stopReason,
    ...(response.usage ? { usage: response.usage as unknown as JsonValue } : {}),
  } };
}

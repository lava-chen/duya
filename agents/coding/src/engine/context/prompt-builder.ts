import type { ModelCompleteRequest, ModelToolDef, SystemPart } from "@duya/ai/schema";
import type { DraftEntryInput, HarnessExtension, RuntimeHandle } from "../shared.js";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { CODING_RUNTIME_CONTEXT_ENTRY, type CodingControlState, type CodingRuntimeContextEntry } from "../../protocol.js";
import { asRuntimeContextEntry, layoutActiveWindow, projectCodingMessages, type CodingProjectionOptions } from "./projector.js";

export interface BuildCodingRequestParams {
  /**
   * L1 global static prefix, byte-identical across actors. Sent as its own
   * system part with a cache breakpoint so any actor can reuse the entry.
   */
  globalSystemPrompt?: string;
  /**
   * L2 session-static prefix: surface identity + capability sections. Sent as
   * a second system part with its own breakpoint; extension `pinnedPrefix`
   * slots join it because they are session-varying too.
   */
  sessionSystemPrompt?: string;
  /**
   * Unsplit session-static prefix, for callers that do not separate global
   * and session layers. Ignored when either split layer is provided.
   */
  baseSystemPrompt?: string;
  /** Optional L3 project rules snapshot placed in a second cacheable prefix part. */
  projectRulesPrompt?: string;
  rt: RuntimeHandle<CodingControlState>;
  entries: ReadonlyArray<StateEntryRecord>;
  tools: ReadonlyArray<ModelToolDef>;
  /** Index of the last static tool in `tools` for KV-cache prefix boundary placement. */
  staticToolPrefixEndIndex?: number;
  extensions?: ReadonlyArray<HarnessExtension<CodingControlState>>;
  /** Context collected and durably admitted by the loop before assembly. */
  context?: Pick<PreparedCodingModelContext, "pinnedPrefix">;
  projection?: CodingProjectionOptions;
  /** Prepare a draft for budget planning before running final-request hooks. */
  deferHooks?: boolean;
}

export interface PreparedCodingModelContext {
  pinnedPrefix: string[];
  noticeEntry?: DraftEntryInput;
  pinnedSources?: Record<string, string[]>;
}

export async function prepareCodingModelContext({
  rt, entries, extensions = [], extraDynamicNotices = [], capabilityFingerprint,
}: Pick<BuildCodingRequestParams, "rt" | "entries" | "extensions"> & {
  extraDynamicNotices?: ReadonlyArray<string>;
  capabilityFingerprint?: string;
}): Promise<PreparedCodingModelContext> {
  const pinnedPrefix: string[] = [];
  const dynamicTail: string[] = [];
  const pinnedSources: Record<string, string[]> = {};
  const append = (to: string[], from: ReadonlyArray<string>) => {
    for (const value of from) if (value.trim()) to.push(value.trim());
  };
  for (const extension of extensions) {
    if (!extension.contextSlots) continue;
    const patch = await extension.contextSlots({ state: rt.state, entries, mounts: rt.mounts });
    const prefix: string[] = [];
    append(prefix, patch.pinnedPrefix ?? []);
    if (prefix.length) pinnedSources[`extension:${extension.name}`] = prefix;
    pinnedPrefix.push(...prefix);
    append(dynamicTail, patch.dynamicTail ?? []);
  }
  append(dynamicTail, extraDynamicNotices);
  if (rt.state.capabilityNotice) append(dynamicTail, [rt.state.capabilityNotice]);

  // The loop calls this after draining tools/steers. Do not add model-visible text
  // ahead of outstanding tool results if this helper is used at a suspended boundary.
  if (rt.state.pendingToolCalls?.length) return { pinnedPrefix, ...(Object.keys(pinnedSources).length ? { pinnedSources } : {}) };
  const notices = [...new Set(dynamicTail)];
  const { conversationIndices } = layoutActiveWindow(entries);
  let previous: string[] | undefined;
  for (let i = conversationIndices.length - 1; i >= 0; i--) {
    const entry = asRuntimeContextEntry(entries[conversationIndices[i]!]!);
    if (entry && entry.capabilityFingerprint === capabilityFingerprint) {
      previous = entry.notices;
      break;
    }
  }
  if (notices.length === (previous?.length ?? 0) && notices.every((notice, index) => notice === previous?.[index])) {
    return { pinnedPrefix, ...(Object.keys(pinnedSources).length ? { pinnedSources } : {}) };
  }
  const data: CodingRuntimeContextEntry = { kind: CODING_RUNTIME_CONTEXT_ENTRY, notices,
    ...(capabilityFingerprint !== undefined ? { capabilityFingerprint } : {}),
  };
  return { pinnedPrefix, pinnedSources, noticeEntry: { kind: data.kind, data } };
}

/**
 * Assembles the static prefix and the admitted causal history. Volatile runtime
 * slots are never injected directly: doing so would retract a previously sent item.
 */
export async function buildCodingModelRequest(
  params: BuildCodingRequestParams,
): Promise<ModelCompleteRequest> {
  const context = params.context ?? await prepareCodingModelContext(params);
  // Each layer gets its own system part and breakpoint. The pinnedPrefix slots
  // join the session layer: they come from extensions and mounts, so they vary
  // per session just like the surface and capability sections.
  const globalText = params.globalSystemPrompt?.trim() ?? "";
  const sessionText = [params.sessionSystemPrompt?.trim() ?? "", ...context.pinnedPrefix]
    .filter(Boolean).join("\n\n");
  const baseText = params.baseSystemPrompt?.trim() ?? "";

  const systemParts: SystemPart[] = [];
  if (globalText) {
    systemParts.push({ text: globalText, cacheHint: "prefix_boundary" });
  }
  if (sessionText) {
    systemParts.push({ text: sessionText, cacheHint: "prefix_boundary" });
  }
  if (systemParts.length === 0 && baseText) {
    systemParts.push({ text: baseText, cacheHint: "prefix_boundary" });
  }
  if (params.projectRulesPrompt && params.projectRulesPrompt.trim().length > 0) {
    systemParts.push({
      text: params.projectRulesPrompt.trim(),
      cacheHint: "prefix_boundary",
    });
  }

  const messages = projectCodingMessages(params.entries, {
    ...params.projection,
    maskBeforeEntryId:
      params.projection?.maskBeforeEntryId ?? params.rt.state.observationMaskBeforeEntryId ?? null,
  });

  const boundaryIdx =
    toolsLengthBoundaryIndex(params.tools.length, params.staticToolPrefixEndIndex);
  const tools: ModelToolDef[] = params.tools.map((tool, idx) =>
    idx === boundaryIdx
      ? { ...tool, cacheHint: tool.cacheHint ?? "prefix_boundary" }
      : { ...tool },
  );

  const req: ModelCompleteRequest = {
    ...(systemParts.length > 0 ? { system: systemParts } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  };

  return params.deferHooks ? req : applyCodingModelHooks(req, params.rt, params.extensions);
}

export async function applyCodingModelHooks(
  request: ModelCompleteRequest,
  rt: RuntimeHandle<CodingControlState>,
  extensions: ReadonlyArray<HarnessExtension<CodingControlState>> = [],
  onChange?: (name: string) => void,
): Promise<ModelCompleteRequest> {
  for (const ext of extensions) {
    if (!ext.hooks?.beforeModelCall) continue;
    const before = onChange ? JSON.stringify(request) : undefined;
    request = await ext.hooks.beforeModelCall(request, rt);
    if (onChange && before !== JSON.stringify(request)) onChange(ext.name);
  }
  return request;
}

function toolsLengthBoundaryIndex(length: number, requested?: number): number {
  if (length <= 0) return -1;
  if (requested === undefined || !Number.isFinite(requested)) return length - 1;
  return Math.max(0, Math.min(length - 1, Math.floor(requested)));
}

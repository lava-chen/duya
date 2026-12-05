import type { ModelCompleteRequest, ModelToolDef, SystemPart } from "@duya/ai/schema";
import type { HarnessExtension, RuntimeHandle } from "../shared.js";
import type { StateEntryRecord } from "@duya/protocol";
import type { CodingControlState } from "../../protocol.js";
import { projectCodingMessages, type CodingProjectionOptions } from "./projector.js";

export interface BuildCodingRequestParams {
  baseSystemPrompt: string;
  /** Optional L3 project rules snapshot placed in a second cacheable prefix part. */
  projectRulesPrompt?: string;
  rt: RuntimeHandle<CodingControlState>;
  entries: ReadonlyArray<StateEntryRecord>;
  tools: ReadonlyArray<ModelToolDef>;
  /** Index of the last static tool in `tools` for KV-cache prefix boundary placement. */
  staticToolPrefixEndIndex?: number;
  extensions?: ReadonlyArray<HarnessExtension<CodingControlState>>;
  extraDynamicNotices?: ReadonlyArray<string>;
  projection?: CodingProjectionOptions;
  /** Prepare a draft for budget planning before running final-request hooks. */
  deferHooks?: boolean;
}

/**
 * KV-Cache aware prompt assembly owned by `@duya/agent-coding`:
 * - Pinned system prefix (`baseSystemPrompt` + instructions + skills + MCP summary) gets `cacheHint: "prefix_boundary"`.
 * - Last tool definition gets `cacheHint: "prefix_boundary"` so the full tool JSON schema prefix hits cache.
 * - Dynamic tail (mounts + transient notices) is appended only at the end so it never invalidates the prefix cache.
 */
export async function buildCodingModelRequest(
  params: BuildCodingRequestParams,
): Promise<ModelCompleteRequest> {
  const pinnedParts: string[] = [];
  const dynamicTail: string[] = [];

  if (params.baseSystemPrompt.trim().length > 0) {
    pinnedParts.push(params.baseSystemPrompt.trim());
  }

  for (const ext of params.extensions ?? []) {
    if (!ext.contextSlots) continue;
    const patch = await ext.contextSlots({
      state: params.rt.state,
      entries: params.entries,
      mounts: params.rt.mounts,
    });
    if (patch.pinnedPrefix) {
      for (const s of patch.pinnedPrefix) {
        if (s.trim().length > 0) pinnedParts.push(s.trim());
      }
    }
    if (patch.dynamicTail) {
      for (const s of patch.dynamicTail) {
        if (s.trim().length > 0) dynamicTail.push(s.trim());
      }
    }
  }

  if (params.extraDynamicNotices) {
    for (const notice of params.extraDynamicNotices) {
      if (notice.trim().length > 0) dynamicTail.push(notice.trim());
    }
  }

  const systemParts: SystemPart[] = [];
  if (pinnedParts.length > 0) {
    systemParts.push({
      text: pinnedParts.join("\n\n"),
      cacheHint: "prefix_boundary",
    });
  }
  if (params.projectRulesPrompt && params.projectRulesPrompt.trim().length > 0) {
    systemParts.push({
      text: params.projectRulesPrompt.trim(),
      cacheHint: "prefix_boundary",
    });
  }
  if (params.rt.state.capabilityNotice) {
    systemParts.push({ text: params.rt.state.capabilityNotice });
  }

  const messages = projectCodingMessages(params.entries, {
    ...params.projection,
    maskBeforeEntryId:
      params.projection?.maskBeforeEntryId ?? params.rt.state.observationMaskBeforeEntryId ?? null,
  });
  if (dynamicTail.length > 0) {
    const tailText = dynamicTail.join("\n\n");
    const last = messages[messages.length - 1];
    if (last && last.role === "user") {
      last.content.push({ type: "text", text: tailText });
    } else {
      messages.push({ role: "user", content: [{ type: "text", text: tailText }] });
    }
  }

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
): Promise<ModelCompleteRequest> {
  for (const ext of extensions) {
    if (ext.hooks?.beforeModelCall) request = await ext.hooks.beforeModelCall(request, rt);
  }
  return request;
}

function toolsLengthBoundaryIndex(length: number, requested?: number): number {
  if (length <= 0) return -1;
  if (requested === undefined || !Number.isFinite(requested)) return length - 1;
  return Math.max(0, Math.min(length - 1, Math.floor(requested)));
}

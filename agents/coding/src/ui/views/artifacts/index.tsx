import React from "react";
import {
  ARTIFACTS_TRAIT_ID,
  isArtifactEntry,
} from "../../../protocol.js";
import type { UiExtension } from "../../extensions/types";

/**
 * Built-in UI extension implementing `duya.artifacts/v1` rendering.
 */
export function createArtifactsUiExtension(): UiExtension {
  return {
    name: "builtin.ui.artifacts",
    order: 10,
    register(api) {
      api.registerRenderer({
        id: "builtin.ui.artifacts.item",
        tier: "trait",
        trait: ARTIFACTS_TRAIT_ID,
        entryKind: "artifacts.item",
        renderEntry: (entry) => {
          if (!isArtifactEntry(entry.data)) return null;
          const data = entry.data;
          const label = data.title ?? data.path ?? data.artifactId;
          return (
            <div
              key={entry.entry_id}
              data-duya-entry="artifacts.item"
              className="rounded-lg border border-[var(--border)] bg-[var(--panel-surface)] px-3 py-2 text-xs text-[var(--text)]"
            >
              <div className="flex items-center gap-2">
                <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
                  {data.artifactKind}
                </span>
                <span className="font-medium">{label}</span>
              </div>
              {data.summary ? (
                <div className="mt-1 text-[var(--muted)]">{data.summary}</div>
              ) : null}
              {data.diff ? (
                <pre className="mt-2 max-h-48 overflow-auto rounded bg-[var(--surface)] p-2 font-mono text-[11px] text-[var(--muted)]">
                  {data.diff}
                </pre>
              ) : null}
            </div>
          );
        },
      });
    },
  };
}

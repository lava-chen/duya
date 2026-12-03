import { ARTIFACTS_TRAIT_ID, isArtifactEntry } from "@duya/harness/traits/artifacts";
import type { TuiExtension } from "../../types.js";
import { legacyLines } from "../../../rendering/legacy-lines.js";
import { paint, truncateCols } from "../../../theme.js";

/**
 * Built-in TUI extension implementing `duya.artifacts/v1` entry rendering.
 */
export function createArtifactsTuiExtension(): TuiExtension {
  return {
    name: "builtin.artifacts",
    order: 20,
    register(api) {
      api.registerRenderer({
        id: "builtin.artifacts.item",
        tier: "trait",
        trait: ARTIFACTS_TRAIT_ID,
        entryKind: "artifacts.item",
        renderEntry: (entry, ctx) => {
          if (!isArtifactEntry(entry.data)) return null;
          const data = entry.data;
          const label = data.title ?? data.path ?? data.artifactId;
          const line = `${paint(ctx.palette.accent, `[artifact:${data.artifactKind}]`)} ${paint(
            ctx.palette.muted,
            truncateCols(label, Math.max(18, ctx.cols - 22)),
          )}`;
          return [
            {
              id: entry.entry_id,
              key: `${entry.entry_id}:${ctx.theme}`,
              render: () => legacyLines([line]),
            },
          ];
        },
      });
    },
  };
}

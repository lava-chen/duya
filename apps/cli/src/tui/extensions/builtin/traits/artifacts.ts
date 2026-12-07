import type { TuiExtension } from "@duya/tui";
import { legacyLines } from "@duya/tui";
import { paint, truncateCols } from "@duya/tui";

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
        trait: "duya.artifacts/v1",
        entryKind: "artifacts.item",
        renderEntry: (entry, ctx) => {
          const data = entry.data as { artifactId?: unknown; artifactKind?: unknown; title?: unknown; path?: unknown } | null;
          if (!data || typeof data.artifactId !== "string") return null;
          const label = typeof data.title === "string" ? data.title : typeof data.path === "string" ? data.path : data.artifactId;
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

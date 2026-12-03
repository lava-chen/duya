import {
  INTERACTION_TRAIT_ID,
  isInteractionRequestedEntry,
} from "@duya/harness/traits/interaction";
import type { TuiExtension } from "../../types.js";
import { legacyLines } from "../../../rendering/legacy-lines.js";
import { compactJson, paint, truncateCols } from "../../../theme.js";

/**
 * Built-in TUI extension implementing generic `duya.interaction/v1` rendering
 * for `ui.widget` slots and `interaction.requested` entries.
 */
export function createInteractionTuiExtension(): TuiExtension {
  return {
    name: "builtin.interaction",
    order: 30,
    register(api) {
      api.registerRenderer({
        id: "builtin.interaction.requested",
        tier: "trait",
        trait: INTERACTION_TRAIT_ID,
        entryKind: "interaction.requested",
        renderEntry: (entry, ctx) => {
          if (!isInteractionRequestedEntry(entry.data)) return null;
          const data = entry.data;
          const line = `${paint(ctx.palette.accent, `[interaction:${data.uiKind}]`)} ${paint(
            ctx.palette.muted,
            compactJson(data.payload, Math.max(20, ctx.cols - data.uiKind.length - 20)),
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

      api.registerRenderer({
        id: "builtin.interaction.widget",
        tier: "trait",
        trait: INTERACTION_TRAIT_ID,
        renderWidget: (key, payload, ctx) => {
          if (payload.content === null || payload.content === undefined) return [];
          const lines = Array.isArray(payload.content)
            ? payload.content.map((line) =>
                paint(ctx.palette.muted, truncateCols(String(line), Math.max(16, ctx.cols - 2))),
              )
            : [
                paint(
                  ctx.palette.muted,
                  `[${key}] ${compactJson(payload.content, Math.max(16, ctx.cols - key.length - 6))}`,
                ),
              ];
          return [
            {
              id: `widget:${key}`,
              key: `widget:${key}:${ctx.theme}:${JSON.stringify(payload.content)}`,
              render: () => legacyLines(lines),
            },
          ];
        },
      });
    },
  };
}

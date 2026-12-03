import {
  INTERACTION_TRAIT_ID,
  isInteractionRequestedEntry,
} from "@duya/harness/traits/interaction";
import type { StyledLine } from "../../../engine/index.js";
import type { TuiExtension } from "../../types.js";
import { legacyLines } from "../../../rendering/legacy-lines.js";
import { compactJson, paint, truncateCols } from "../../../theme.js";

/**
 * Built-in TUI extension implementing generic `duya.interaction/v1` rendering
 * for `ui.widget` slots, `interaction.requested` entries, and suspended prompts.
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

      api.registerRenderer({
        id: "builtin.interaction.coding_question",
        tier: "trait",
        trait: INTERACTION_TRAIT_ID,
        uiKind: "coding.question",
        renderInteraction: (req, cols): StyledLine[] => {
          const payload = req.payload as {
            questions?: Array<{
              id?: string;
              question?: string;
              options?: Array<{ label?: string }>;
            }>;
          } | null;
          const questions = Array.isArray(payload?.questions) ? payload.questions : [];
          const first = questions[0];
          if (!first?.question) {
            return [
              {
                spans: [{ text: "Input requested. Type your response or /cancel", style: { fg: "warning" } }],
              },
            ];
          }
          const lines: StyledLine[] = [
            {
              spans: [
                { text: "[question] ", style: { fg: "warning", bold: true } },
                { text: truncateCols(first.question, Math.max(20, cols - 12)), style: { fg: "text" } },
              ],
            },
          ];
          if (Array.isArray(first.options) && first.options.length > 0) {
            const optsText = first.options
              .map((o, i) => `${i + 1}. ${o.label ?? ""}`)
              .join("  ");
            lines.push({
              spans: [{ text: `  ${truncateCols(optsText, Math.max(20, cols - 4))}`, style: { fg: "muted" } }],
            });
          }
          lines.push({
            spans: [{ text: "  Enter answer (or choice number) and press Enter, or /cancel", style: { fg: "muted" } }],
          });
          return lines;
        },
      });
    },
  };
}

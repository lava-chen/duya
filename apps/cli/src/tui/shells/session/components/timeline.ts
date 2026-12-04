import type { SessionProjection } from "@duya/agent-coding/presentation";
import { createBuiltinTuiRegistry } from "../../../extensions/builtin/index.js";
import { serializeLines } from "../../../rendering/ansi.js";
import { shellColors } from "../../../rendering/legacy-lines.js";
import { timelineBlocks } from "../../../rendering/styled-timeline.js";
import type { TuiExtensionRegistry } from "../../../runtime/registry.js";
import { paint, type AnsiPalette } from "../../../theme.js";

let defaultRegistry: TuiExtensionRegistry | undefined;
function getDefaultRegistry(): TuiExtensionRegistry {
  return (defaultRegistry ??= createBuiltinTuiRegistry());
}

export function renderTimelineLines(params: {
  projection: SessionProjection;
  rawMode: boolean;
  cols: number;
  palette: AnsiPalette;
  registry?: TuiExtensionRegistry;
}): string[] {
  const { projection, rawMode, cols, palette } = params;
  const registry = params.registry ?? getDefaultRegistry();
  const markdown = registry.resolveMarkdownService();
  const tokens = {
    ...shellColors,
    ...(markdown.themeTokens?.(false) ?? {}),
    accent: 6,
    warning: 3,
    muted: 244,
    "menu.selected": 236,
  };
  const blocks = timelineBlocks(
    projection,
    "dark",
    rawMode,
    markdown,
    0,
    {},
    registry,
    cols,
  );

  const lines: string[] = [];
  for (const block of blocks) {
    lines.push(...serializeLines(block.render(cols), { theme: tokens, color: true }));
  }

  if (lines.length === 0) {
    lines.push(
      paint(
        palette.muted,
        rawMode
          ? "[raw inspector] No entries yet."
          : "Session ready. Type a prompt and press Enter.",
      ),
    );
  }
  return lines;
}

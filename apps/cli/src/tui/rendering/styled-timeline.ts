import type { SessionProjection } from "@duya/agent-coding/presentation";
import { createBuiltinTuiRegistry } from "../extensions/builtin/index.js";
import type { MarkdownService } from "../extensions/types.js";
import type { LinkContext } from "../links/target.js";
import { LineDocument, type DocumentBlock } from "./document.js";
import type { StyledLine } from "../engine/index.js";
import type { TuiExtensionRegistry } from "../runtime/registry.js";
import { themeFor, type ThemeName } from "../theme.js";

let defaultRegistry: TuiExtensionRegistry | undefined;
function getDefaultRegistry(): TuiExtensionRegistry {
  return (defaultRegistry ??= createBuiltinTuiRegistry());
}

/**
 * Projects session entries and active ephemeral streams into `DocumentBlock`s via the
 * tiered `TuiExtensionRegistry` (User > Protocol > Trait > Raw fallback).
 */
export function timelineBlocks(
  snap: SessionProjection,
  theme: ThemeName,
  rawMode: boolean,
  markdown: MarkdownService,
  from = 0,
  context: LinkContext = {},
  registry: TuiExtensionRegistry = getDefaultRegistry(),
  cols = 80,
): DocumentBlock[] {
  const { palette: basePalette } = themeFor(theme);
  const palette = { ...basePalette, ...registry.getThemeOverrides() };
  const ctx = registry.createContext({
    cols,
    theme,
    palette,
    rawMode,
    markdown,
    linkContext: context,
    protocol: snap.protocol,
    traits: snap.traits,
  });

  const blocks: DocumentBlock[] = [];
  for (const entry of snap.entries.slice(from)) {
    blocks.push(...registry.resolveEntryBlocks(entry, ctx));
  }
  for (const eph of Object.values(snap.ephemeralByCallId)) {
    blocks.push(...registry.resolveEphemeralBlocks(eph, ctx));
  }
  return blocks;
}

export function renderStyledTimeline(
  snap: SessionProjection,
  theme: ThemeName,
  rawMode: boolean,
  markdown: MarkdownService,
  width: number,
  from = 0,
  context: LinkContext = {},
  registry: TuiExtensionRegistry = getDefaultRegistry(),
): StyledLine[] {
  const document = new LineDocument();
  document.resize(width);
  document.setBlocks(
    timelineBlocks(snap, theme, rawMode, markdown, from, context, registry, width),
  );
  return document.getVisibleLines(0, document.lineCount);
}

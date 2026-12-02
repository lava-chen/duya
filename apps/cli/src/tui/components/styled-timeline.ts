import type { SessionProjection } from "@duya/client";
import { CODING_PROTOCOL_ID, type CodingStateEntryData } from "@duya/agent-coding/protocol";
import { sanitizeText, type StyledLine } from "../engine/index.js";
import type { LinkContext } from "../links/target.js";
import { MarkdownRenderer } from "../markdown/renderer.js";
import { LineDocument, type DocumentBlock } from "../rendering/document.js";
import { prefixLines } from "../rendering/width.js";
import { legacyLines } from "../shell/legacy-lines.js";
import { themeFor, type ThemeName } from "../theme.js";
import { renderTimelineLines } from "./timeline.js";

/** Keep legacy formatters at the boundary while assistant prose uses semantic lines. */
export function timelineBlocks(snap: SessionProjection, theme: ThemeName, rawMode: boolean, markdown: MarkdownRenderer, from = 0, context: LinkContext = {}): DocumentBlock[] {
  const palette = themeFor(theme).palette;
  const blocks: DocumentBlock[] = [];
  const legacy = (id: string, key: string, projection: SessionProjection) => blocks.push({
    id, key: key + theme + rawMode,
    render: (width) => legacyLines(renderTimelineLines({ projection, cols: width, palette, rawMode })),
  });
  const prose = (id: string, text: string, streaming: boolean) => {
    blocks.push(...markdown.blocks(text, { ...context, width: 80, themeId: theme, streaming, blockId: id }).map((block) => ({
      ...block, render: (width: number) => prefixLines(block.render(Math.max(1, width - (width > 2 ? 2 : 0))), width > 2 ? "  " : ""),
    })));
  };
  for (const entry of snap.entries.slice(from)) {
    const data = entry.data as unknown as CodingStateEntryData;
    if (snap.protocol !== CODING_PROTOCOL_ID || rawMode || data?.kind !== "conversation.assistant_turn") {
      legacy(entry.entry_id, JSON.stringify(entry), { ...snap, entries: [entry], ephemeralByCallId: {} }); continue;
    }
    blocks.push({ id: entry.entry_id, key: entry.entry_id + theme, render: () => [{ spans: [
      { text: "assistant", style: { fg: "accent", bold: true } }, { text: ` (${sanitizeText(data.stopReason)})`, style: { fg: "muted" } },
    ] }] });
    data.content.forEach((content, index) => {
      if (content.type === "text") prose(`${entry.entry_id}:${index}`, content.text, false);
      else legacy(`${entry.entry_id}:${index}`, JSON.stringify(content), { ...snap, entries: [{ ...entry, data: { ...data, content: [content] } as unknown as typeof entry.data }], ephemeralByCallId: {} });
    });
  }
  for (const eph of Object.values(snap.ephemeralByCallId)) {
    if (snap.protocol !== CODING_PROTOCOL_ID || rawMode || eph.kind !== "model") {
      legacy(eph.callId, JSON.stringify(eph), { ...snap, entries: [], ephemeralByCallId: { [eph.callId]: eph } }); continue;
    }
    legacy(`${eph.callId}:meta`, JSON.stringify([eph.thinking, eph.toolCalls]), { ...snap, entries: [], ephemeralByCallId: { [eph.callId]: { ...eph, text: "" } } });
    prose(eph.callId, eph.text, true);
  }
  return blocks;
}

export function renderStyledTimeline(snap: SessionProjection, theme: ThemeName, rawMode: boolean, markdown: MarkdownRenderer, width: number, from = 0, context: LinkContext = {}): StyledLine[] {
  const document = new LineDocument(); document.resize(width);
  document.setBlocks(timelineBlocks(snap, theme, rawMode, markdown, from, context));
  return document.getVisibleLines(0, document.lineCount);
}

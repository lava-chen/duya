import type { EphemeralCallState, SessionProjection } from "@duya/client";
import { CODING_PROTOCOL_ID, type CodingStateEntryData } from "@duya/agent-coding/protocol";
import { AGENT_COMMANDS_ENTRY, AGENT_COMMAND_RESULT_ENTRY } from "@duya/harness/protocol";
import type { StateEntryRecord } from "@duya/protocol";
import {
  ANSI,
  compactJson,
  paint,
  truncateCols,
  wrapPlainText,
  type AnsiPalette,
} from "../theme.js";
import {
  formatStreamingProcessBlock,
  formatToolCallInvoke,
  formatToolResultEntry,
} from "./tool-call.js";

function renderCodingEntryLines(
  entry: StateEntryRecord,
  cols: number,
  palette: AnsiPalette,
): string[] {
  const data = entry.data as CodingStateEntryData | null;
  if (!data || typeof data !== "object") {
    return [`${paint(palette.muted, `[entry ${entry.entry_seq}] ${compactJson(entry.data, cols - 14)}`)}`];
  }

  const lines: string[] = [];
  switch (data.kind) {
    case "conversation.user_msg": {
      const badge = data.isSteer ? `${paint(palette.warning, "[steer]")} ` : "";
      const text = data.content
        .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
        .join(" ");
      const wrapped = wrapPlainText(text, Math.max(16, cols - 8));
      lines.push(
        `${paint(palette.user + ANSI.bold, "you")} ${badge}${paint(palette.promptBg + palette.text, ` ${wrapped[0] ?? ""} `)}`,
      );
      for (const extra of wrapped.slice(1)) {
        lines.push(`    ${paint(palette.promptBg + palette.text, ` ${extra} `)}`);
      }
      break;
    }
    case "conversation.assistant_turn": {
      lines.push(
        `${paint(palette.accent + ANSI.bold, "assistant")} ${paint(palette.muted, `(${data.stopReason})`)}`,
      );
      for (const block of data.content) {
        if (block.type === "thinking" && block.text) {
          lines.push(
            `  ${paint(palette.thinking, "[thinking]")} ${paint(palette.muted, truncateCols(block.text.replace(/\s+/g, " "), Math.max(18, cols - 16)))}`,
          );
        } else if (block.type === "text" && block.text) {
          for (const w of wrapPlainText(block.text, Math.max(18, cols - 4))) {
            lines.push(`  ${paint(palette.text, w)}`);
          }
        } else if (block.type === "tool_use") {
          lines.push(...formatToolCallInvoke(block.name, block.input, cols, palette));
        }
      }
      break;
    }
    case "conversation.tool_result":
      lines.push(...formatToolResultEntry(data, cols, palette));
      break;
    case "conversation.compaction":
      lines.push(
        paint(palette.muted, `[compaction] ${truncateCols(data.summary, Math.max(20, cols - 15))}`),
      );
      break;
    case "artifacts.item":
      lines.push(
        `${paint(palette.accent, `[artifact:${data.artifactKind}]`)} ${paint(palette.muted, truncateCols(data.title ?? data.path ?? data.artifactId, Math.max(18, cols - 22)))}`,
      );
      break;
    case "common.system_note":
      lines.push(
        `${paint(palette.warning, `[system:${data.reason}]`)} ${paint(palette.muted, compactJson(data.detail, Math.max(18, cols - 24)))}`,
      );
      break;
    default:
      lines.push(
        paint(palette.muted, `[${entry.kind}] ${compactJson(entry.data, Math.max(16, cols - 16))}`),
      );
  }
  return lines;
}

function renderEphemeralLines(
  eph: EphemeralCallState,
  cols: number,
  palette: AnsiPalette,
): string[] {
  if (eph.kind === "process") {
    return formatStreamingProcessBlock(eph, cols, palette);
  }
  if (eph.kind !== "model") {
    return [`  ${paint(palette.muted, `[stream ${eph.callId}] ${eph.rawChunks.length} chunks`)}`];
  }

  const lines: string[] = [
    `${paint(palette.accent + ANSI.bold, "assistant")} ${paint(palette.muted, "(streaming)")}`,
  ];
  if (eph.thinking) {
    lines.push(
      `  ${paint(palette.thinking, "[thinking]")} ${paint(palette.muted, truncateCols(eph.thinking.replace(/\s+/g, " "), Math.max(18, cols - 16)))}`,
    );
  }
  if (eph.text) {
    for (const w of wrapPlainText(eph.text, Math.max(18, cols - 4))) {
      lines.push(`  ${paint(palette.text, w)}`);
    }
  }
  for (const tc of Object.values(eph.toolCalls)) {
    lines.push(
      `  ${paint(palette.thinking, `> ${tc.name || "tool"}`)} ${paint(palette.muted, truncateCols(tc.argsText, Math.max(16, cols - 20)))}`,
    );
  }
  return lines;
}

function renderRawInspectorLines(
  projection: SessionProjection,
  cols: number,
  palette: AnsiPalette,
): string[] {
  const lines: string[] = [];
  for (const entry of projection.entries) {
    lines.push(
      `${paint(palette.accent, `#${entry.entry_seq}`)} ${ANSI.bold}${entry.kind}${ANSI.reset} ${paint(palette.muted, entry.entry_id.slice(0, 10))}`,
    );
    lines.push(`  ${paint(palette.muted, compactJson(entry.data, Math.max(20, cols - 4)))}`);
  }
  for (const eph of Object.values(projection.ephemeralByCallId)) {
    lines.push(
      `${paint(palette.warning, `[ephemeral:${eph.kind}]`)} ${eph.callId} ${compactJson(eph, Math.max(20, cols - 24))}`,
    );
  }
  return lines;
}

export function renderTimelineLines(params: {
  projection: SessionProjection;
  rawMode: boolean;
  cols: number;
  palette: AnsiPalette;
}): string[] {
  const { projection, rawMode, cols, palette } = params;
  if (!rawMode) {
    const lines: string[] = [];
    for (const entry of projection.entries) {
      if (entry.kind === AGENT_COMMANDS_ENTRY) continue;
      const data = entry.data;
      if (entry.kind === AGENT_COMMAND_RESULT_ENTRY && data && typeof data === "object" && !Array.isArray(data) && typeof data.text === "string") {
        for (const line of wrapPlainText(data.text, Math.max(16, cols - 4))) {
          lines.push(paint(data.ok === true ? palette.muted : palette.warning, line));
        }
      } else if (projection.protocol === CODING_PROTOCOL_ID) {
        lines.push(...renderCodingEntryLines(entry, cols, palette));
      } else {
        lines.push(...renderRawInspectorLines({ ...projection, entries: [entry], ephemeralByCallId: {} }, cols, palette));
      }
    }
    for (const eph of Object.values(projection.ephemeralByCallId)) {
      lines.push(...(projection.protocol === CODING_PROTOCOL_ID ? renderEphemeralLines(eph, cols, palette)
        : renderRawInspectorLines({ ...projection, entries: [], ephemeralByCallId: { [eph.callId]: eph } }, cols, palette)));
    }
    if (lines.length === 0) {
      lines.push(paint(palette.muted, "Session ready. Type a prompt and press Enter."));
    }
    return lines;
  }

  const raw = renderRawInspectorLines(projection, cols, palette);
  if (raw.length === 0) {
    raw.push(paint(palette.muted, "[raw inspector] No entries yet."));
  }
  return raw;
}

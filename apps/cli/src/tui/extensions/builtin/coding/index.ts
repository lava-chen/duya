import { CODING_PROTOCOL_ID, CODING_TRAITS } from "@duya/agent-coding/protocol";
import type { ConversationToolResultEntry } from "@duya/harness/protocol";
import type { TuiExtension, TuiRenderContext } from "../../types.js";
import type { DocumentBlock } from "../../../rendering/document.js";
import { legacyLines } from "../../../rendering/legacy-lines.js";
import { ANSI, compactJson, paint, truncateCols, type AnsiPalette } from "../../../theme.js";

function makeToolBlock(id: string, key: string, lines: string[]): DocumentBlock[] {
  return [{ id, key, render: () => legacyLines(lines) }];
}

function formatCodingToolCall(
  name: string,
  input: Record<string, unknown>,
  cols: number,
  palette: AnsiPalette,
): string[] | null {
  const width = Math.max(20, cols - 4);
  if (name === "read" && typeof input.path === "string") {
    return [`  ${paint(palette.thinking, "> read")} ${paint(palette.muted, truncateCols(input.path, width - 8))}`];
  }
  if (name === "write" && typeof input.path === "string") {
    const lineCount = typeof input.data === "string" ? input.data.split("\n").length : 0;
    return [
      `  ${paint(palette.thinking, "> write")} ${paint(palette.muted, `${truncateCols(input.path, width - 20)} (${lineCount} lines)`)}`,
    ];
  }
  if (name === "edit" && typeof input.path === "string") {
    const lines = [
      `  ${paint(palette.thinking, "> edit")} ${paint(palette.accent, truncateCols(input.path, width - 9))}`,
    ];
    if (typeof input.oldText === "string") {
      for (const l of input.oldText.split("\n").slice(0, 3)) {
        lines.push(`    ${paint(palette.diffDelBg + palette.diffDel, truncateCols(`- ${l}`, width - 4))}`);
      }
    }
    if (typeof input.newText === "string") {
      for (const l of input.newText.split("\n").slice(0, 3)) {
        lines.push(`    ${paint(palette.diffAddBg + palette.diffAdd, truncateCols(`+ ${l}`, width - 4))}`);
      }
    }
    return lines;
  }
  if (name === "bash" && typeof input.command === "string") {
    return [`  ${paint(palette.thinking, `$ ${truncateCols(input.command, width - 4)}`)}`];
  }
  return null;
}

function formatCodingToolResult(
  data: ConversationToolResultEntry,
  cols: number,
  palette: AnsiPalette,
): string[] | null {
  if (!data.ok) return null;
  const icon = paint(palette.success, "✓");
  const width = Math.max(20, cols - 6);
  const out = data.output as Record<string, unknown> | null;

  if (data.toolName === "read" && out && typeof out.bytes_read === "number") {
    return [`  ${icon} ${paint(palette.muted, `read ${out.bytes_read} bytes`)}`];
  }
  if ((data.toolName === "write" || data.toolName === "edit") && out && typeof out.bytes_written === "number") {
    return [`  ${icon} ${paint(palette.muted, `${data.toolName} ${out.bytes_written} bytes`)}`];
  }
  if (data.toolName === "bash" && out && typeof out.exit_code === "number") {
    const lines = [`  ${icon} ${paint(palette.muted, `bash exit=${out.exit_code}`)}`];
    const stdout = typeof out.stdout === "string" ? out.stdout.trim() : "";
    if (stdout) {
      for (const l of stdout.split("\n").slice(-3)) {
        lines.push(`    ${paint(palette.muted, truncateCols(l, width - 2))}`);
      }
    }
    return lines;
  }
  if (data.toolName === "todo_write" && out && typeof out.count === "number") {
    return [`  ${icon} ${paint(palette.muted, `todo_write (${out.count} items)`)}`];
  }
  return [
    `  ${icon} ${paint(palette.muted, `${data.toolName}: ${compactJson(data.output, Math.max(16, width - data.toolName.length - 2))}`)}`,
  ];
}

/**
 * Built-in Coding protocol extension (`duya.coding/v1`).
 *
 * Isolates all `@duya/agent-coding/protocol` specialization (edit diffs, bash process streaming,
 * file I/O summaries) behind the standard `TuiExtension` boundary.
 */
export function createCodingTuiExtension(): TuiExtension {
  return {
    name: "builtin.coding",
    order: 50,
    register(api) {
      api.registerProtocolTraits?.(CODING_PROTOCOL_ID, CODING_TRAITS);
      api.registerRenderer({
        id: "builtin.coding.tool_call",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderToolCall: (name, input, ctx: TuiRenderContext) => {
          const lines = formatCodingToolCall(name, input, ctx.cols, ctx.palette);
          if (!lines) return null;
          return makeToolBlock(`coding:tc:${name}`, `${name}:${ctx.theme}:${JSON.stringify(input)}`, lines);
        },
      });

      api.registerRenderer({
        id: "builtin.coding.tool_result",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderToolResult: (entry, ctx: TuiRenderContext) => {
          const lines = formatCodingToolResult(entry, ctx.cols, ctx.palette);
          if (!lines) return null;
          return makeToolBlock(`coding:tr:${entry.toolCallId}`, `${entry.toolCallId}:${ctx.theme}`, lines);
        },
      });

      api.registerRenderer({
        id: "builtin.coding.ephemeral_process",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderEphemeral: (eph, ctx: TuiRenderContext) => {
          if (eph.kind !== "process") return null;
          const lines = [
            `  ${paint(ctx.palette.thinking, "bash")} ${paint(ctx.palette.muted, `${ANSI.dim}(running)${ANSI.reset}`)}`,
          ];
          const combined = (eph.stdout + eph.stderr).trim();
          if (combined) {
            for (const l of combined.split("\n").slice(-4)) {
              lines.push(`    ${paint(ctx.palette.muted, truncateCols(l, Math.max(18, ctx.cols - 6)))}`);
            }
          }
          return makeToolBlock(
            eph.callId,
            `${eph.callId}:${eph.lastChunkIndex}:${ctx.theme}`,
            lines,
          );
        },
      });
    },
  };
}

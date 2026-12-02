import type { EphemeralCallState } from "@duya/client";
import type { CodingStateEntryData } from "@duya/harness/agents/coding/protocol";
import { ANSI, compactJson, paint, truncateCols, type AnsiPalette } from "../theme.js";

export function formatToolCallInvoke(
  name: string,
  input: Record<string, unknown>,
  cols: number,
  palette: AnsiPalette,
): string[] {
  const width = Math.max(20, cols - 4);
  if (name === "read" && typeof input.path === "string") {
    return [`  ${paint(palette.thinking, `> read`)} ${paint(palette.muted, truncateCols(input.path, width - 8))}`];
  }
  if (name === "write" && typeof input.path === "string") {
    const lineCount = typeof input.data === "string" ? input.data.split("\n").length : 0;
    return [
      `  ${paint(palette.thinking, `> write`)} ${paint(palette.muted, `${truncateCols(input.path, width - 20)} (${lineCount} lines)`)}`,
    ];
  }
  if (name === "edit" && typeof input.path === "string") {
    const lines = [
      `  ${paint(palette.thinking, `> edit`)} ${paint(palette.accent, truncateCols(input.path, width - 9))}`,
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
  return [
    `  ${paint(palette.thinking, `> ${name}`)} ${paint(palette.muted, compactJson(input, Math.max(16, width - name.length - 4)))}`,
  ];
}

export function formatToolResultEntry(
  data: Extract<CodingStateEntryData, { kind: "conversation.tool_result" }>,
  cols: number,
  palette: AnsiPalette,
): string[] {
  const icon = data.ok ? paint(palette.success, "✓") : paint(palette.error, "✗");
  const width = Math.max(20, cols - 6);

  if (!data.ok) {
    return [`  ${icon} ${paint(palette.error, `${data.toolName}: ${truncateCols(data.error ?? "failed", width)}`)}`];
  }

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

  return [
    `  ${icon} ${paint(palette.muted, `${data.toolName}: ${compactJson(data.output, Math.max(16, width - data.toolName.length - 2))}`)}`,
  ];
}

export function formatStreamingProcessBlock(
  eph: EphemeralCallState,
  cols: number,
  palette: AnsiPalette,
): string[] {
  const lines = [`  ${paint(palette.thinking, "bash")} ${paint(palette.muted, `${ANSI.dim}(running)${ANSI.reset}`)}`];
  const combined = (eph.stdout + eph.stderr).trim();
  if (combined) {
    for (const l of combined.split("\n").slice(-4)) {
      lines.push(`    ${paint(palette.muted, truncateCols(l, Math.max(18, cols - 6)))}`);
    }
  }
  return lines;
}

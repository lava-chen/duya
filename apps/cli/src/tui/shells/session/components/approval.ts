import type { TrapRecord } from "@duya-ai/protocol";
import { ANSI, compactJson, paint, type AnsiPalette } from "../../../theme.js";

export function renderApprovalLines(
  pendingTraps: ReadonlyArray<TrapRecord>,
  cols: number,
  palette: AnsiPalette,
): string[] {
  if (pendingTraps.length === 0) return [];
  const trap = pendingTraps[0]!;
  return [
    `${paint(palette.warning + ANSI.bold, `TRAP APPROVAL (${pendingTraps.length}):`)} ${trap.resource}.${trap.action} ${paint(palette.muted, compactJson(trap.prompt, Math.max(16, cols - 44)))}`,
    `  ${paint(palette.success, "[y] Approve (/approve)")}   ${paint(palette.error, "[n] Deny (/deny)")}`,
  ];
}

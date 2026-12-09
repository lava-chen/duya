import { paint, truncateCols, type AnsiPalette } from "@duya/tui";
import { parseSubagentTaskReport, subagentReportGroups } from "../presentation/subagents.js";

function terminalTaskText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
}
function shortTaskMode(mode: unknown): string {
  return mode === "reusable" ? "Reusable" : "One-shot";
}
function childSwitchLine(id: unknown, palette: AnsiPalette): string[] {
  if (typeof id !== "string" || !id || terminalTaskText(id) !== id) return [];
  return [`    ${paint(palette.muted, `/switch ${id}`)}`];
}

export function formatSubagentToolCall(
  name: string, input: Record<string, unknown>, width: number, palette: AnsiPalette,
): string[] | null {
  if (name === "spawn_agent") {
    const role = typeof input.role === "string" ? input.role : "explorer";
    const mode = typeof input.mode === "string" ? input.mode : "one_shot";
    const label = typeof input.name === "string" ? input.name : role;
    const prompt = typeof input.taskBrief === "string" ? input.taskBrief : typeof input.prompt === "string" ? input.prompt : "";
    return [`  ${paint(palette.thinking, "> agent")} ${paint(palette.muted, truncateCols(terminalTaskText(`${label} · ${shortTaskMode(mode)} · ${prompt}`), width - 8))}`];
  }
  if (name === "wait_agent") {
    const count = Array.isArray(input.targets) ? input.targets.length : 0;
    return [`  ${paint(palette.thinking, "> agents")} ${paint(palette.muted, count ? `Waiting for ${count} ${count === 1 ? "task" : "tasks"}` : "Waiting")}`];
  }
  return null;
}

export function formatSubagentToolResult(
  name: string, out: Record<string, unknown> | null, width: number, palette: AnsiPalette,
): string[] | null {
  const icon = paint(palette.success, "✓");
  if (name === "spawn_agent" && typeof out?.child_actor_id === "string") {
    const role = terminalTaskText(typeof out.name === "string" ? out.name : typeof out.role === "string" ? out.role : "Agent");
    const brief = typeof out.taskBrief === "string" ? ` · ${terminalTaskText(out.taskBrief)}` : "";
    return [`  ${icon} ${paint(palette.muted, truncateCols(`${role} · ${shortTaskMode(out.mode)} · Started${brief}`, width))}`,
      ...childSwitchLine(out.child_actor_id, palette)];
  }
  if (name === "send_input" && typeof out?.child_actor_id === "string") {
    return [`  ${icon} ${paint(palette.muted, "Follow-up task submitted")}`, ...childSwitchLine(out.child_actor_id, palette)];
  }
  if (name === "wait_agent" && Array.isArray(out?.results)) {
    return out.results.flatMap((value: unknown) => {
      const report = parseSubagentTaskReport(value);
      if (!report || !value || typeof value !== "object") return [];
      const status = { completed: "Done", failed: "Failed", cancelled: "Cancelled", budget_exhausted: "Budget exhausted" }[report.status];
      const glyph = report.status === "completed" ? icon : paint(palette.warning, "!");
      const summary = terminalTaskText(report.summary);
      const name = Reflect.get(value, "name");
      const from = typeof name === "string" ? `From ${terminalTaskText(name)} · ` : "";
      return [
        `  ${glyph} ${paint(palette.muted, truncateCols(summary ? `${from}${status} · ${summary}` : `${from}${status}`, width))}`,
        ...subagentReportGroups(report).flatMap(group => group.values.length > 0
          ? [`    ${paint(palette.muted, truncateCols(`${group.en}: ${terminalTaskText(group.values.join("; "))}`, width - 2))}`] : []),
        ...childSwitchLine(Reflect.get(value, "child_actor_id"), palette),
      ];
    });
  }
  return null;
}

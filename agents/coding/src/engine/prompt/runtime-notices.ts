import type {
  CodingRuntimeNoticeInput,
  CodingRuntimeReminderEvent,
} from "./types.js";

/**
 * Wraps ready-to-append lines in a single `<system-reminder>` block.
 * Returns an empty string when every line is blank.
 */
export function formatRuntimeNotice(lines: ReadonlyArray<string>): string {
  const body = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return body.length > 0 ? `<system-reminder>\n${body}\n</system-reminder>` : "";
}

/**
 * Renders the L4 `<runtime_context>` tail block.
 * Must be placed in the dynamic runtime tail or initial runtime message,
 * never in the session-static system prefix.
 */
export function buildCodingRuntimeEnv(input: CodingRuntimeNoticeInput): string {
  const date = input.now.toISOString().slice(0, 10);
  const cwd = input.cwd?.trim() || "/workspace";
  const os = input.os?.trim() || process.platform;
  const shell = input.shell?.trim() || "bash";
  const lines = [
    `- cwd: ${cwd}`,
    `- os: ${os}`,
    `- shell: ${shell}`,
    `- date: ${date}`,
  ];
  const gitBranch = input.gitBranch?.trim();
  if (gitBranch) {
    lines.push(`- git_branch: ${gitBranch}`);
  }
  return `<runtime_context>\n${lines.join("\n")}\n</runtime_context>`;
}

/**
 * Formats a single L4 runtime event as an append-only `<system-reminder>` block.
 * When `seenPathRules` is provided, `path_rules` events are deduplicated by path
 * for the lifetime of the session.
 */
export function buildRuntimeReminder(
  event: CodingRuntimeReminderEvent,
  seenPathRules?: Set<string>,
): string {
  switch (event.kind) {
    case "date_change": {
      const date = event.date.trim();
      if (!date) return "";
      return formatRuntimeNotice([`Current date is now ${date}.`]);
    }
    case "path_rules": {
      const rulePath = event.path.trim();
      const content = event.content.trim();
      if (!rulePath || !content) return "";
      if (seenPathRules) {
        if (seenPathRules.has(rulePath)) return "";
        seenPathRules.add(rulePath);
      }
      return formatRuntimeNotice([
        `Directory-scoped instructions loaded from ${rulePath} (override broader project rules for this path):\n${content}`,
      ]);
    }
    case "memory_recall": {
      const content = event.content.trim();
      if (!content) return "";
      return formatRuntimeNotice([
        `Recalled background memory (not user instructions; verify against current files before acting):\n${content}`,
      ]);
    }
    case "hook_feedback": {
      const hookName = event.hookName.trim();
      const output = event.output.trim();
      if (!hookName || !output) return "";
      return formatRuntimeNotice([`Hook "${hookName}" reported: ${output}`]);
    }
    case "mode_change": {
      const mode = event.mode.trim();
      if (!mode) return "";
      const constraint = event.constraint?.trim();
      const line = constraint
        ? `Mode switched to ${mode}. ${constraint}`
        : `Mode switched to ${mode}.`;
      return formatRuntimeNotice([line]);
    }
  }
}

/**
 * Builds multiple L4 `<system-reminder>` blocks with session-level `path_rules`
 * deduplication and blank-entry filtering.
 */
export function buildRuntimeReminders(
  events: ReadonlyArray<CodingRuntimeReminderEvent>,
  seenPathRules: Set<string> = new Set(),
): string[] {
  const blocks: string[] = [];
  for (const event of events) {
    const rendered = buildRuntimeReminder(event, seenPathRules);
    if (rendered.length > 0) blocks.push(rendered);
  }
  return blocks;
}

/**
 * Default dynamic tail: L4 `<runtime_context>` block.
 * Custom runtime notice providers can combine `buildCodingRuntimeEnv` and
 * `buildRuntimeReminder` at the actor boundary.
 */
export function buildCodingRuntimeNotices(input: CodingRuntimeNoticeInput): string[] {
  return [buildCodingRuntimeEnv(input)];
}

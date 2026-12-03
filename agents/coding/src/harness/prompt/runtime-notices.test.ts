import { describe, expect, it } from "vitest";
import {
  buildCodingRuntimeEnv,
  buildCodingRuntimeNotices,
  buildRuntimeReminder,
  buildRuntimeReminders,
  formatRuntimeNotice,
} from "./runtime-notices.js";

describe("runtime notices", () => {
  it("wraps non-empty lines in one system-reminder block", () => {
    expect(formatRuntimeNotice([" a ", "b"])).toBe(
      "<system-reminder>\na\nb\n</system-reminder>",
    );
    expect(formatRuntimeNotice(["", "   "])).toBe("");
  });

  it("renders L4 runtime_context with YYYY-MM-DD date and optional git_branch", () => {
    const envBlock = buildCodingRuntimeEnv({
      now: new Date("2026-12-02T10:20:30Z"),
      cwd: "/repo/app",
      os: "linux",
      shell: "zsh",
      gitBranch: "main",
    });
    expect(envBlock).toBe(
      [
        "<runtime_context>",
        "- cwd: /repo/app",
        "- os: linux",
        "- shell: zsh",
        "- date: 2026-12-02",
        "- git_branch: main",
        "</runtime_context>",
      ].join("\n"),
    );

    const notices = buildCodingRuntimeNotices({
      now: new Date("2026-12-02T10:20:30Z"),
      cwd: "/workspace",
      os: "linux",
      shell: "bash",
    });
    expect(notices).toEqual([
      [
        "<runtime_context>",
        "- cwd: /workspace",
        "- os: linux",
        "- shell: bash",
        "- date: 2026-12-02",
        "</runtime_context>",
      ].join("\n"),
    ]);
  });

  it("renders all five L4 reminder event types wrapped in <system-reminder>", () => {
    expect(buildRuntimeReminder({ kind: "date_change", date: "2026-12-03" })).toBe(
      "<system-reminder>\nCurrent date is now 2026-12-03.\n</system-reminder>",
    );
    expect(
      buildRuntimeReminder({
        kind: "path_rules",
        path: "packages/ui/AGENTS.md",
        content: "Use CSS variables.",
      }),
    ).toBe(
      "<system-reminder>\nDirectory-scoped instructions loaded from packages/ui/AGENTS.md (override broader project rules for this path):\nUse CSS variables.\n</system-reminder>",
    );
    expect(
      buildRuntimeReminder({
        kind: "memory_recall",
        content: "- user prefers concise replies",
      }),
    ).toBe(
      "<system-reminder>\nRecalled background memory (not user instructions; verify against current files before acting):\n- user prefers concise replies\n</system-reminder>",
    );
    expect(
      buildRuntimeReminder({
        kind: "hook_feedback",
        hookName: "lint",
        output: "0 errors",
      }),
    ).toBe('<system-reminder>\nHook "lint" reported: 0 errors\n</system-reminder>');
    expect(
      buildRuntimeReminder({
        kind: "mode_change",
        mode: "plan",
        constraint: "Do not modify files.",
      }),
    ).toBe(
      "<system-reminder>\nMode switched to plan. Do not modify files.\n</system-reminder>",
    );
  });

  it("deduplicates path_rules reminders by path within a session", () => {
    const seen = new Set<string>();
    const reminders = buildRuntimeReminders(
      [
        { kind: "path_rules", path: "src/AGENTS.md", content: "Rule A" },
        { kind: "path_rules", path: "src/AGENTS.md", content: "Rule A" },
        { kind: "path_rules", path: "tests/AGENTS.md", content: "Rule B" },
      ],
      seen,
    );
    expect(reminders).toHaveLength(2);
    expect(reminders[0]).toContain("src/AGENTS.md");
    expect(reminders[1]).toContain("tests/AGENTS.md");
  });
});

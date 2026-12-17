import { describe, expect, it } from "vitest";
import { restoreProject } from "./project-store.js";
import { recordCoordinatorToolRound, resetTurnRoundBudget, ROUND_REMIND_AT, ROUND_STRONG_NUDGE_AT } from "./round-budget.js";

describe("round-budget", () => {
  it("treats orchestration tools as zero rounds and counts parallel direct calls in one step once", () => {
    const project = restoreProject(null, "root");
    expect(recordCoordinatorToolRound(project, "create_agent", "step_1")).toBeUndefined();
    expect(recordCoordinatorToolRound(project, "send_message", "step_1")).toBeUndefined();
    expect(project.turnDirectRounds ?? 0).toBe(0);

    // Multiple direct reads in one assistant step count as 1 round
    expect(recordCoordinatorToolRound(project, "read_file", "step_2")).toBeUndefined();
    expect(recordCoordinatorToolRound(project, "search_files", "step_2")).toBeUndefined();
    expect(project.turnDirectRounds).toBe(1);

    for (let i = 3; i <= ROUND_REMIND_AT + 1; i++) {
      recordCoordinatorToolRound(project, "read_file", `step_${i}`);
    }
    const remind = recordCoordinatorToolRound(project, "list_files", "step_remind");
    expect(remind).toContain("consider delegating");

    for (let i = 1; i <= ROUND_STRONG_NUDGE_AT; i++) {
      recordCoordinatorToolRound(project, "run_shell", `step_heavy_${i}`);
    }
    const strong = recordCoordinatorToolRound(project, "edit_file", "step_strong");
    expect(strong).toContain("Delegate remaining investigation or implementation");

    resetTurnRoundBudget(project);
    expect(project.turnDirectRounds).toBe(0);
  });
});

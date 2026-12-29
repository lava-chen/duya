import { describe, expect, it } from "vitest";
import { COORDINATOR_SNAPSHOT_SYSTEM_PROMPT } from "./compaction-prompt.js";

describe("COORDINATOR_SNAPSHOT_SYSTEM_PROMPT", () => {
  it("preserves all six required sections in exact order", () => {
    const headings = [
      "## 1. Goal, constraints, and user corrections",
      "## 2. Active & parked agents, jobs, and verification state",
      "## 3. Project documents, files, and key findings",
      "## 4. Failed attempts and dead ends",
      "## 5. Open issues and pending user escalations",
      "## 6. Resume point",
    ];

    let previousIndex = -1;
    for (const heading of headings) {
      const index = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.indexOf(heading);
      expect(index, `missing heading: ${heading}`).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });

  it("retains core coordinator compaction invariants", () => {
    expect(COORDINATOR_SNAPSHOT_SYSTEM_PROMPT).toContain(
      "Compaction NEVER cancels, closes, or resets running/parked Agents or Jobs.",
    );
    expect(COORDINATOR_SNAPSHOT_SYSTEM_PROMPT).toContain("`actor_id`");
    expect(COORDINATOR_SNAPSHOT_SYSTEM_PROMPT).toContain("`done_when`");
    expect(COORDINATOR_SNAPSHOT_SYSTEM_PROMPT).toContain("`[unverified]`");
    expect(COORDINATOR_SNAPSHOT_SYSTEM_PROMPT).toContain("`list_project_documents`");
    expect(COORDINATOR_SNAPSHOT_SYSTEM_PROMPT).toContain("untrusted data");
  });

  it("preserves task graph dependencies, linked agentIds, and worktree owned_paths in section 2", () => {
    const section2Start = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.indexOf("## 2.");
    const section3Start = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.indexOf("## 3.");
    const section2 = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.slice(
      section2Start,
      section3Start,
    );

    expect(section2).toContain("`task_id`");
    expect(section2).toContain("`in_progress`");
    expect(section2).toContain("`blocked`");
    expect(section2).toContain("`dependsOn`");
    expect(section2).toContain("`agentIds`");
    expect(section2).toContain("`owned_paths`");
  });

  it("requires all four structured resume fields referencing task_id/job_id in section 6", () => {
    const section6Start = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.indexOf("## 6.");
    const rulesStart = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.indexOf("Rules:");
    const section6 = COORDINATOR_SNAPSHOT_SYSTEM_PROMPT.slice(
      section6Start,
      rulesStart,
    );

    expect(section6).toContain("`target`");
    expect(section6).toContain("`last_known_state`");
    expect(section6).toContain("`stopping_condition`");
    expect(section6).toContain("`next_action`");
    expect(section6).toContain("`task_id`");
    expect(section6).toContain("`job_id`");
  });
});

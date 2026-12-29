import { describe, expect, it } from "vitest";
import {
  COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE,
  COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE,
  COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE,
} from "./coordinator-guidance.js";

describe("coordinator-guidance", () => {
  const blocks = [
    COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE,
    COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE,
    COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE,
  ];

  it("exports concise, cache-stable guidance blocks without volatile values", () => {
    for (const block of blocks) {
      expect(typeof block).toBe("string");
      expect(block.trim()).toBe(block);
      expect(block.length).toBeGreaterThan(80);
      expect(block.length).toBeLessThan(800);
      // Guard against accidentally embedding ISO timestamps or template slots
      // that would defeat prompt-prefix caching.
      expect(block).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      expect(block).not.toMatch(/\{\{.*\}\}/);
    }
  });

  it("covers focus preservation, follow-up folding, and live-state re-anchoring", () => {
    expect(COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE).toContain("full requested end state");
    expect(COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE).toContain("never shrink scope");
    expect(COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE).toContain("follow-up user requests");
    expect(COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE).toContain("`tasks`");
    expect(COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE).toContain("`jobs`");
    expect(COORDINATOR_FOCUS_AND_FIDELITY_GUIDANCE).toContain("worktrees");
  });

  it("covers discovery-first delegation, worker reuse, and disjoint parallel ownership", () => {
    expect(COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE).toContain("read-only");
    expect(COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE).toContain("`ask_question`");
    expect(COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE).toContain("`send_to_agent`");
    expect(COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE).toContain("`owned_paths`");
    expect(COORDINATOR_DELEGATION_DISCIPLINE_GUIDANCE).toContain("`context_doc_paths`");
  });

  it("covers wakeup restraint, milestone summaries, completion audit, and escalation rules", () => {
    expect(COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE).toContain("not new user requests");
    expect(COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE).toContain("waiting/acknowledged");
    expect(COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE).toContain("2–3 sentence");
    expect(COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE).toContain("`audit_project_completion`");
    expect(COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE).toContain("repeated failed paths");
    expect(COORDINATOR_COLLABORATION_AND_PROGRESS_GUIDANCE).toContain("safety or policy refusals");
  });
});

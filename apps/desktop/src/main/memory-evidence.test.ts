import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { memoryEvidence, type Admission } from "./memory-evidence";

const row: Admission = { actor: "actor-1", template: "harness-registration-1", workspace: "/example", profile: "workspace",
  harness: "non-coding-harness", revision: 1 };
const projections = new Map([[row.harness, () => ({ push() {}, complete() { return []; } })]]);

test("a local admission is workspace-specific, survives restart and cannot be revived after exclusion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "duya-evidence-test-"));
  let revision = 1;
  const reopen = () => memoryEvidence(directory, item => item.revision === revision, projections);
  try {
    reopen().admission(row);
    reopen().admission(row);
    expect(reopen().canReview("actor-1", "/example")).toBe(true);
    expect(reopen().canReview("actor-1", "/unrelated")).toBe(false);
    const reader = { get: vi.fn(), entries: vi.fn() };
    await expect(reopen().export(reader, "/unrelated", "scope-2", new Map(), 0, Date.now(), new Set())).resolves.toMatchObject({ cutoffs: [] });
    expect(reader.get).not.toHaveBeenCalled();
    revision++;
    await expect(reopen().export(reader, "/example", "scope-1", new Map(), 0, Date.now(), new Set())).resolves.toMatchObject({ cutoffs: [] });
    expect(reader.get).not.toHaveBeenCalled();
    revision--;
    reopen().exclude("actor-1", "/example");
    reopen().admission(row); // An idempotent launch replay must not restore permission.
    expect(reopen().sources("/example")).toEqual([]);
    expect(reopen().canReview("actor-1", "/example")).toBeFalsy();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("discovers each authorized project once and ignores revoked or excluded sources", () => {
  const directory = mkdtempSync(join(tmpdir(), "duya-projects-test-"));
  try {
    const evidence = memoryEvidence(directory, item => item.projectGrant === "active", projections);
    evidence.admission({ ...row, projectGrant: "active" });
    evidence.admission({ ...row, actor: "actor-2", projectGrant: "active" });
    evidence.admission({ ...row, actor: "actor-3", workspace: "/other", projectGrant: "active" });
    evidence.admission({ ...row, actor: "actor-4", workspace: "/previous", projectGrant: "revoked" });
    expect(evidence.knownProjects(row.harness)).toEqual(new Set(["/example", "/other", "/previous"]));
    expect(evidence.knownProjects("unrelated")).toEqual(new Set());
    expect(evidence.sources("/previous")).toEqual([]);
    expect(evidence.workspaces()).toEqual(new Set(["/example", "/other"]));
    expect(evidence.sources("/other")).toEqual([{ actor: "actor-3", harness: row.harness }]);
    evidence.exclude("actor-3", "/other");
    expect(evidence.workspaces()).toEqual(new Set(["/example"]));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

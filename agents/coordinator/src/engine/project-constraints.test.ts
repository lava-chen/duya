import { expect, it } from "vitest";
import { projectConstraintPrefix, changeProjectConstraints as command } from "./project-constraints.js";
import { restoreProject } from "./project-store.js";

const assignment = (ledger: Parameters<typeof projectConstraintPrefix>[0], message: string, scope: string | undefined, at: number) => projectConstraintPrefix(ledger,scope,at) + message;

const start = Date.UTC(2026, 11, 9, 4);
it("only changes the ledger for an explicit command and persists supersession across restore", () => {
  expect(command(undefined, "Please make this read only.", 1, start)).toBeUndefined();
  const first = command(undefined, "/constraint set project release 1h Changes are allowed.", 2, start)!;
  const updated = command(first.ledger, "/constraint set project release 2h Read-only until CI clears.", 3, start + 60_000)!;
  expect(updated.changed).toMatchObject({ revision: 3, supersedes: 2 });
  const before = restoreProject(null, "coordinator");
  const after = restoreProject(JSON.parse(JSON.stringify({ ...before, constraints: updated.ledger })), "coordinator");
  const next = assignment(after.constraints, "Inspect tests.", "/workspace", start + 60_000);
  expect(next).toContain("Read-only until CI clears.");
  expect(next).not.toContain("Changes are allowed.");
  expect(next).toContain("Kernel grants still apply");
  expect(next).toContain("Inspect tests.");
  expect(assignment(after.constraints, "Inspect tests.", "/workspace", start + 9_000_000)).toContain("\n[]\n\nAssignment:\nInspect tests.");
});

it("filters unrelated scopes without treating similarly named folders as children", () => {
  const docs = command(undefined, "/constraint set /workspace/docs format 15m Do not change Markdown heading levels.", 2, start)!.ledger;
  const all = command(docs, "/constraint set project ops 1h No external deployment.", 3, start)!.ledger;
  expect(assignment(all, "Check docs.", "/workspace/docs/api", start)).toContain("heading levels");
  expect(assignment(all, "Check root.", "/workspace", start)).toContain("heading levels");
  const sibling = assignment(all, "Check docsite.", "/workspace/docsite", start);
  expect(sibling).not.toContain("heading levels");
  expect(sibling).toContain("No external deployment");
  expect(assignment(all, "Old unknown scope.", undefined, start)).not.toContain("heading levels");
  const removed = command(all, "/constraint remove /workspace/docs format", 4, start)!;
  expect(removed.changed).toMatchObject({ revision: 4, supersedes: 2 });
  expect(assignment(removed.ledger, "Check docs.", "/workspace/docs", start)).not.toContain("heading levels");
});

it("rejects invalid paths, excessive durations, and active entries that cannot fit the assignment budget", () => {
  expect(command(undefined, "/constraint set /workspace/../etc bad 1h example", 2, start)?.ledger).toBeUndefined();
  expect(command(undefined, "/constraint set project bad 8d example", 2, start)?.ledger).toBeUndefined();
  const one = command(undefined, "/constraint set project one 1h " + "甲".repeat(200), 3, start)!.ledger;
  const two = command(one, "/constraint set project two 1h " + "乙".repeat(200), 4, start)!.ledger;
  expect(two?.entries).toHaveLength(2);
  expect(command(two, "/constraint set project three 1h " + "丙".repeat(200), 5, start)?.ledger).toBeUndefined();
});

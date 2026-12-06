import { afterEach, beforeEach, expect, it } from "vitest";
import { promisify } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Candidate } from "../../../../../agents/dreaming/src/model.mts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("./local.mjs", import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`../../../../../agents/dreaming/fixtures/${name}.json`, import.meta.url));
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "duya-dreaming-cli-")); });
afterEach(() => { rmSync(dir, { force: true, recursive: true }); });
const args = (...cmd: string[]) => ["--experimental-strip-types", cli, "--db", join(dir, "memory.db"), "--project", "duya-fixture", "--json", ...cmd];
function call(...cmd: string[]) {
  const result = spawnSync(process.execPath, args(...cmd), { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
const approval = (candidate: Candidate) => ["apply", candidate.candidate_id, candidate.candidate_digest,
  String(candidate.base_version), String(candidate.revocation_epoch)];
function rejected(code: string, ...cmd: string[]) {
  // Runtime experimental warnings on Node 22 may follow the JSON error line.
  const result = spawnSync(process.execPath, args(...cmd), { encoding: "utf8" });
  expect(result.status).toBe(1);
  const jsonLine = result.stderr.split("\n").find(line => line.startsWith("{"));
  expect(JSON.parse(jsonLine ?? "{}")).toMatchObject({ code });
}

it("runs the actual local CLI through review, concurrent apply, current read and historical revoke", async () => {
  const pending = call("run", fixture("pitfall")) as Candidate;
  const reviewed = call("review", pending.candidate_id) as Candidate;
  expect(reviewed.changes).toMatchObject([{ type: "add", entry: {
    evidence_refs: [{ session_id: "pitfall", entry_id: "finding" }],
  } }]);
  const results = await Promise.all([exec(process.execPath, args(...approval(reviewed))), exec(process.execPath, args(...approval(reviewed)))]);
  expect(results.map(result => JSON.parse(result.stdout))).toEqual([
    { version_id: 1, published: true }, { version_id: 1, published: true },
  ]);
  expect(call("show").head_version).toBe(1);
  expect(call("revoke", "source", "pitfall", "context").revocation_epoch).toBe(1);
  expect(call("show", "1").entries).toEqual([]);
  rejected("STALE_REVIEW", "review", pending.candidate_id);
  const clean = call("run", fixture("pitfall")) as Candidate;
  expect(call(...approval(clean))).toEqual({ version_id: 2, published: true });
  const entry = call("show").entries[0];
  call("revoke", "entry", entry.entry_id);
  expect(call("rollback", "2").published).toBe(false);
  expect(call("show", "2").entries).toEqual([]);
});

it("rejects stale approval across independent CLI processes after a manual correction", () => {
  const pending = call("run", fixture("convention")) as Candidate;
  call("rule", "set", "releases.checks", "Human rule.");
  rejected("STALE_REVIEW", ...approval(pending));
  expect(call("show").entries).toMatchObject([{ author_kind: "user", value: "Human rule." }]);
  const conflict = call("run", fixture("rule-conflict")) as Candidate;
  expect(conflict.changes[0].type).toBe("conflict_needs_review");
  expect(call(...approval(conflict))).toEqual({ version_id: 1, published: false });
});

it("serializes different concurrent approvals: one commits and the other goes stale", async () => {
  const a = call("run", fixture("pitfall")) as Candidate;
  const b = call("run", fixture("convention")) as Candidate;
  const results = await Promise.allSettled([exec(process.execPath, args(...approval(a))), exec(process.execPath, args(...approval(b)))]);
  const winner = results.find(row => row.status === "fulfilled");
  const loser = results.find(row => row.status === "rejected");
  expect(winner?.status === "fulfilled" && JSON.parse(winner.value.stdout)).toEqual({ version_id: 1, published: true });
  expect(loser?.status === "rejected" && String(loser.reason.stderr)).toContain("STALE_REVIEW");
  expect(call("show").entries).toHaveLength(1);
});

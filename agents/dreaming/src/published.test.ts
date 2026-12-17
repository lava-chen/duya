import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { logicalId, type Memory } from "./model.mts";
import { compilePublished } from "./published.mts";
import { reflect } from "./reflection.mts";
import { MemoryStore } from "./store.mts";

it("builds recent change previews from approved versions and redacts revoked notes in the timeline", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-overview-"));
  const store = new MemoryStore(join(dir, "test.sqlite"), "test");
  try {
    expect(store.publishedOverview()).toEqual({ version: 0, revocations: 0, changes: [] });
    store.setRule("private.note", "do not surface after revocation");
    store.setRule("testing", "previous");
    const head = store.setRule("testing", "current").version_id;
    store.revokeEntry(logicalId("private.note"));
    expect(store.publishedOverview()).toMatchObject({ version: head, revocations: 1, changes: [
      { kind: "updated", version: head, key: "testing", path: "rules.md", value: "current", previous: "previous" },
    ] });
    expect(JSON.stringify(store.publishedOverview())).not.toContain("private.note");
    expect(JSON.stringify(store.publishedOverview())).not.toContain("do not surface");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("renders approved state and removes stale pages and orphan generations on revoke and rollback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-view-"));
  const store = new MemoryStore(join(dir, "test.sqlite"), "test", { directory: join(dir, "view"), projectId: "test" });
  const published = join(dir, "view", "published");
  const read = (file: string) => readFileSync(join(published, file), "utf8");
  const refs = ["first", "second"].map(session_id => ({ session_id, entry_id: "trace", quote: "Run the test before approval." }));
  try {
    store.setRule("testing", "Review the output.");
    const input = { format: "duya.dreaming.synthetic/v1", project_id: "test", sessions: refs.map(ref => ({
      session_id: ref.session_id, segments: [{ segment_id: "s", complete: true, turns: [{ turn_id: "t", complete: true,
        entries: [{ entry_id: ref.entry_id, text: ref.quote }],
      }] }],
    })) };
    const steps = [...refs.map(ref => ({ action: "read", ...ref })), { action: "finish", claims: [
      { kind: "wiki", key: "wiki.testing", category: "convention", value: "Run tests before approval.", evidence: refs },
      { kind: "note", key: "build.testing", category: "pitfall", value: "Approval requires test results.", evidence: [refs[0]] },
    ] }];
    const candidate = await reflect(store, input, async () => steps.shift());
    expect(read("MEMORY.md")).not.toContain("wiki.testing");
    expect(readdirSync(join(published, "wiki"))).toEqual([]);
    const receipt = store.publish(candidate);
    const manifest = JSON.parse(read("MANIFEST.json"));
    expect(manifest).toMatchObject({ version_id: receipt.version_id, entry_count: 3, revocation_epoch: 0 });
    const preview = store.previewPublished();
    expect(preview.manifest).toEqual(manifest);
    expect(store.publishedOverview().changes.find(change => change.key === "wiki.testing")).toMatchObject({
      kind: "added", path: expect.stringMatching(/^wiki\//), sources: [{ session: "first", entry: "trace" }, { session: "second", entry: "trace" }],
    });
    for (const file of manifest.files) {
      expect(createHash("sha256").update(read(file.path)).digest("hex")).toBe(file.sha256);
      expect(preview.files.get(file.path)).toBe(read(file.path));
    }
    const note = readdirSync(join(published, "notes"))[0]!;
    expect(read("notes/" + note)).toContain("Approval requires test results.");
    const wiki = readdirSync(join(published, "wiki"))[0]!;
    expect(read("wiki/" + wiki)).toContain("## evidence_refs");
    const orphan = join(dir, "view", ".published-dead00");
    mkdirSync(orphan);
    writeFileSync(join(orphan, "summary.md"), "crash leftover");
    store.renderPublished();
    expect(read("MANIFEST.json")).toBe(JSON.stringify(manifest, null, 2) + "\n");
    expect(readdirSync(join(dir, "view"))).toHaveLength(2);

    store.revokeEntry(logicalId("build.testing"));
    expect(readdirSync(join(published, "notes"))).toEqual([]);
    expect(store.previewPublished().files.has("notes/" + note)).toBe(false);
    expect(read("summary.md")).not.toContain("build.testing");
    expect(read("MEMORY.md")).not.toContain("build.testing");
    store.revokeSource(refs[1]);
    expect(store.publishedOverview().changes.some(change => change.key === "wiki.testing")).toBe(false);
    expect(readdirSync(join(published, "wiki"))).toEqual([]);
    expect(read("summary.md")).not.toContain("wiki.testing");
    expect(read("MEMORY.md")).not.toContain("wiki.testing");
    expect(JSON.parse(read("MANIFEST.json")).revocation_epoch).toBe(2);
    store.setRule("testing", "Check the current test.");
    store.rollback(receipt.version_id);
    expect(read("rules.md")).toContain("Check the current test.");
    expect(read("rules.md")).not.toContain("Review the output.");
    expect(read("summary.md")).not.toContain("wiki.testing");
    expect(read("summary.md")).not.toContain("build.testing");

    const summaryPath = join(published, "summary.md");
    rmSync(summaryPath);
    writeFileSync(summaryPath, "Untrusted manual edit");
    expect(store.previewPublished().files.get("summary.md")).toContain("Check the current test.");
    expect(read("summary.md")).toBe("Untrusted manual edit");
    expect(store.readStartupSummary().summary).toContain("Check the current test.");
    expect(store.show().entries).toHaveLength(1);
  } finally {
    store.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

it.each([
  { name: "ASCII", unit: "x" },
  { name: "UTF-8", unit: "測" },
  { name: "long multi-byte prose", unit: "測".repeat(1000) },
])("bounds the UTF-8 summary and retains priority for $name", ({ unit }) => {
  const entry = (key: string, category: Memory["category"], author_kind: Memory["author_kind"] = "dream"): Memory => ({
    key, category, author_kind, entry_id: logicalId(key), value: unit, observed_at: "2026-12-06T00:00:00.000Z",
    evidence_refs: [], input_refs: [],
  });
  const rules = [entry("rule.01", "convention", "user"), entry("rule.02", "convention", "user")];
  const many = Array.from({ length: 200 }, (_, i) => [
    entry(`wiki.${i}`, "convention"), entry(`state.${i}`, "status"),
  ]).flat();
  const view = { version_id: 9, revocation_epoch: 3, entries: [...many, ...rules] };
  const output = compilePublished("demo", view);
  const text = output.files.get("summary.md")!;
  const included = text.split("\n").filter(line => line.startsWith("- ["));
  expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(60);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  expect(text).toContain("[rule.01]");
  expect(text).toContain("[rule.02]");
  expect(text).toContain("[wiki.0]");
  expect(text).not.toContain("[state.");
  expect(text.trimEnd().endsWith(`(+${view.entries.length - included.length} more approved entries in MEMORY.md; use project memory tools to inspect)`)).toBe(true);
  expect(output.manifest.summary_truncated).toBe(true);
  expect(compilePublished("demo", { ...view, entries: [...view.entries].reverse() })).toEqual(output);
});

it("counts fixed headings and omissions against the line cap", () => {
  const entries: Memory[] = Array.from({ length: 100 }, (_, i) => ({
    key: `rule.${i}`, entry_id: logicalId(`rule.${i}`), value: "Brief", category: "convention", author_kind: "user",
    observed_at: null, evidence_refs: [], input_refs: [],
  }));
  const text = compilePublished("demo", { version_id: 8, revocation_epoch: 0, entries }).files.get("summary.md")!;
  expect(text.trimEnd().split("\n")).toHaveLength(60);
  const count = text.split("\n").filter(line => line.startsWith("- [")).length;
  expect(text).toContain(`(+${entries.length - count} more approved entries in MEMORY.md;`);
});

it("pins at most three approved multi-session observations, leaving uncorroborated and volatile bodies on demand", () => {
  function entry(key: string, value: string, category: Memory["category"], sessions: string[]): Memory {
    return { key, entry_id: logicalId(key), category, value, author_kind: "dream", observed_at: null,
      evidence_refs: sessions.map(session_id => ({ session_id, entry_id: "event" })), input_refs: [] };
  }
  const entries = [
    entry("z.utc", "Use the UTC window start.", "convention", ["one", "two", "three"]),
    entry("b.foo", "Second verified observation.", "pitfall", ["one", "two"]),
    entry("c.foo", "Third verified observation.", "convention", ["one", "two"]),
    entry("d.foo", "Fourth verified observation.", "convention", ["one", "two"]),
    entry("a.repeated", "The same session is not corroboration.", "convention", ["one", "one"]),
    entry("a.status", "An experiment is running.", "status", ["one", "two", "three"]),
  ];
  const output = compilePublished("demo", { version_id: 1, revocation_epoch: 0, entries });
  const summary = output.files.get("summary.md")!;
  expect(summary.indexOf("Use the UTC window start.")).toBeLessThan(summary.indexOf("## Topic Map"));
  expect(summary).toContain("Second verified observation.");
  expect(summary).toContain("Third verified observation.");
  for (const needle of ["Fourth verified observation.", "The same session is not corroboration.", "An experiment is running."]) {
    expect(summary).not.toContain(needle);
    expect([...output.files.values()].some(value => value.includes(needle))).toBe(true);
  }
  expect(summary).toContain(`[a.status] (as of unknown) -> note_id: ${logicalId("a.status")}`);
});

import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { compare, digest, refKey, type Memory } from "./model.mts";

type View = { version_id: number; revocation_epoch: number; entries: Memory[] };
type Category = "Hard Rules" | "Wiki" | "Pitfalls" | "Conventions" | "Scoped Statuses";
const categories: Category[] = ["Hard Rules", "Wiki", "Pitfalls", "Conventions", "Scoped Statuses"];
const MAX_LINES = 60;
const MAX_BYTES = 4096;

function group(entry: Memory): Category {
  if (entry.author_kind === "user") return "Hard Rules";
  if (entry.key.startsWith("wiki.")) return "Wiki";
  if (entry.category === "pitfall") return "Pitfalls";
  return entry.category === "status" ? "Scoped Statuses" : "Conventions";
}

function page(entry: Memory) {
  const slug = entry.key.replaceAll(/[^a-zA-Z0-9_-]/g, "-") + "-" + digest(entry.key);
  return entry.author_kind === "user" ? "rules.md" : (group(entry) === "Wiki" ? "wiki/" : "notes/") + slug + ".md";
}

function inline(text: string, limit = 160) {
  const compact = text.replace(/[\p{C}\s]+/gu, " ").trim();
  const chars = Array.from(compact);
  const clipped = chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : compact;
  return clipped.replace(/[\[\]<>\\`*_&!]/g, "\\$&");
}

function compileSummary(header: string, groups: ReadonlyMap<Category, Memory[]>) {
  const rules = groups.get("Hard Rules")!;
  const topics = [
    ...groups.get("Wiki")!,
    ...[...groups.get("Pitfalls")!, ...groups.get("Conventions")!].sort((a, b) => compare(a.key, b.key)),
    ...groups.get("Scoped Statuses")!,
  ];
  const lines = [header, "## Hard Rules (User-Authored — Must Follow)"];
  const topicHeading = "## Topic Map (Open On Demand)";
  const omitted = (count: number) => `(+${count} more approved entries in MEMORY.md; use project memory tools to inspect)`;
  const rows = [...rules, ...topics];
  if (rows.length === 0) return { text: header + "\nNo approved project memory.\n", truncated: false };

  let included = 0;
  for (const entry of rows) {
    const rule = entry.author_kind === "user";
    const key = entry.key;
    const pointer = rule ? "rules.md" : entry.entry_id;
    const date = rule ? "" : ` (as of ${entry.observed_at?.slice(0, 10) ?? "unknown"})`;
    const lead = `- [${key}] `;
    const tail = date + " -> " + pointer;
    const needsHeading = included === rules.length;
    const headingPending = included < rules.length || needsHeading;
    const after = rows.length - included - 1;
    const remaining = after ? [omitted(after)] : [];
    const extra = [...(headingPending ? [topicHeading] : []), ...remaining];
    const available = MAX_BYTES - Buffer.byteLength([...lines, ...extra, lead + tail, ""].join("\n"));
    const remainingLines = MAX_LINES - lines.length - extra.length - 1;
    if (remainingLines < 0 || available < 3) break;
    const compact = entry.value.replace(/\s+/gu, " ").trim();
    const description = rule ? compact : compact.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0] ?? compact;
    let budget = available;
    if (rule) {
      // Reserve the shortest complete lines of as many later rules as fit.
      for (const later of rules.slice(included + 1, included + 1 + remainingLines)) {
        const minimum = Buffer.byteLength(`- [${later.key}] … -> rules.md\n`);
        if (budget - minimum < 3) break;
        budget -= minimum;
      }
    }
    // Tighten without splitting a UTF-8 code point or a Markdown escape.
    let limit = rule ? 240 : 160;
    let summary = inline(description, limit);
    while (Buffer.byteLength(summary) > budget) summary = inline(description, --limit);
    if (needsHeading) lines.push(topicHeading);
    lines.push(lead + summary + tail);
    included++;
  }
  if (included <= rules.length) lines.push(topicHeading);
  if (included < rows.length) lines.push(omitted(rows.length - included));
  return { text: lines.join("\n") + "\n", truncated: included < rows.length };
}

export function compilePublished(projectId: string, view: View) {
  const { version_id, revocation_epoch } = view;
  const metadata = { project_id: projectId, version_id, revocation_epoch };
  const header = `<!-- READ-ONLY MATERIALIZED VIEW | project_id=${projectId} | version_id=${version_id} | revocation_epoch=${revocation_epoch} | Do not edit. -->`;
  const groups = new Map(categories.map(category => [category, [] as Memory[]]));
  for (const entry of [...view.entries].sort((a, b) => compare(a.key, b.key))) groups.get(group(entry))!.push(entry);
  const summary = compileSummary(header, groups);
  const files = new Map<string, string>([
    ["summary.md", summary.text],
    ["MEMORY.md", [header, "# Project Memory", ...categories.flatMap(category => [
      "", `## ${category}`, ...groups.get(category)!.map(entry => `- [${entry.key}](${page(entry)})`),
    ]), ""].join("\n")],
    ["rules.md", [header, "# Hard Rules", ...groups.get("Hard Rules")!.flatMap(rule => ["", `## ${rule.key}`, "", rule.value]), ""].join("\n")],
  ]);
  for (const entry of categories.slice(1).flatMap(category => groups.get(category)!)) {
    files.set(page(entry), [header, `# ${entry.key}`, "", `- entry_id: ${entry.entry_id}`,
      `- category: ${entry.category}`, `- scope: project ${projectId}`,
      `- observed_at: ${entry.observed_at ?? "unknown"}`, "", entry.value, "", "## evidence_refs",
      ...[...entry.evidence_refs].sort((a, b) => compare(refKey(a), refKey(b)))
        .map(ref => `- \`${ref.session_id}\` / \`${ref.entry_id}\``), ""].join("\n"));
  }
  const manifest = { notice: "READ-ONLY MATERIALIZED VIEW", ...metadata, summary_truncated: summary.truncated,
    entry_count: view.entries.length,
    files: [...files].sort(([a], [b]) => compare(a, b)).map(([path, content]) => ({
      path, sha256: createHash("sha256").update(content).digest("hex"),
    })),
  };
  files.set("MANIFEST.json", JSON.stringify(manifest, null, 2) + "\n");
  return { files, manifest };
}

const generationName = /^\.published-[A-Za-z0-9]{6}$/;

/** Called with the SQLite write lock so an older render cannot overtake a newer one. */
export function replacePublished(directory: string, files: ReadonlyMap<string, string>) {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || (stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.()) {
    throw new Error("Published view parent must be an owner-only directory");
  }
  const target = join(directory, "published");
  const current = lstatSync(target, { throwIfNoEntry: false });
  if (current && (!current.isSymbolicLink() || !generationName.test(readlinkSync(target)))) {
    throw new Error("Published path is occupied by an unmanaged file");
  }

  // A same-directory rename switches one name atomically, including on systems
  // where replacing a non-empty directory directly is unavailable.
  const generation = mkdtempSync(join(directory, ".published-"));
  const name = basename(generation);
  const pointer = join(directory, name + ".link");
  let switched = false;
  try {
    for (const child of ["wiki", "notes"]) mkdirSync(join(generation, child), { mode: 0o700 });
    for (const [file, content] of files) writeFileSync(join(generation, file), content, { flag: "wx", mode: 0o400 });
    symlinkSync(name, pointer, "dir");
    renameSync(pointer, target);
    switched = true;
    // Includes incomplete generations from a killed renderer. Never follow a link.
    for (const old of readdirSync(directory)) {
      if (old === name) continue;
      if (generationName.test(old) || (old.endsWith(".link") && generationName.test(old.slice(0, -5)))) {
        const stale = join(directory, old);
        rmSync(stale, { force: true, recursive: true });
      }
    }
  } finally {
    if (!switched) {
      rmSync(pointer, { force: true });
      rmSync(generation, { force: true, recursive: true });
    }
  }
}

/** Short-lived user instructions, not grants. This state belongs to one Coordinator actor. */
export type ProjectConstraint = {
  key: string;
  scope: string;
  text: string;
  revision: number;
  supersedes?: number;
  expiresAt: number;
};

export type ProjectConstraintLedger = { schemaVersion: 1; entries: ProjectConstraint[] };

export const projectConstraintUsage =
  "Use /constraint set <project|/workspace/folder> <key> <minutes m|hours h|days d> <instruction>, /constraint remove <scope> <key>, or /constraint list.";
const maxLifetimeMs = 7 * 24 * 60 * 60_000;
const keyPattern = /^[a-zA-Z0-9_-]{1,40}$/u;
const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const maxBytes = 1600;
const maxEntries = 12;
type Mutation = { ledger?: ProjectConstraintLedger; message: string; changed?: Pick<ProjectConstraint, "key" | "scope" | "revision" | "expiresAt" | "supersedes"> };

export const isProjectConstraintCommand = (text: string) => /^\/constraint(?:\s|$)/u.test(text);

function canonicalScope(scope: string): string | undefined {
  if (scope === "project") return scope;
  if (scope.length > 160 || !/^\/workspace(?:\/[^\s\\\u0000/]+)*\/?$/u.test(scope)) return;
  const parts = scope.split("/").filter(Boolean);
  if (parts.some(part => part === "." || part === "..")) return;
  return parts.length === 1 ? "project" : "/" + parts.join("/");
}
function live(ledger: ProjectConstraintLedger | undefined, asOf: number) {
  return ledger?.schemaVersion === 1 && Array.isArray(ledger.entries)
    ? ledger.entries.filter(row => row && row.expiresAt > asOf) : [];
}
function exportRows(rows: ProjectConstraint[]) {
  // JSON escapes delimiters in user text. Only current scoped instructions cross the Worker boundary.
  return rows.map(({ key, scope, text }) => ({ key, scope, text }));
}

export function changeProjectConstraints(
  ledger: ProjectConstraintLedger | undefined, command: string, revision: number, asOf: number,
): Mutation | undefined {
  if (!isProjectConstraintCommand(command)) return;
  if (/[\r\n\u0000]/u.test(command)) return { message: projectConstraintUsage };
  const rows = live(ledger, asOf);
  if (command === "/constraint list") {
    return { message: rows.length === 0 ? "No active project constraints." : rows.map(row =>
      `${row.scope} · ${row.key} (until ${new Date(row.expiresAt).toISOString()}): ${row.text}`).join("\n") };
  }
  const removed = /^\/constraint\s+remove\s+(\S+)\s+(\S+)$/u.exec(command);
  const desired = /^\/constraint\s+set\s+(\S+)\s+(\S+)\s+(\d{1,5})([mhd])\s+(\S.*)$/u.exec(command);
  const args = removed ?? desired;
  const scope = args && canonicalScope(args[1]!);
  const key = args?.[2];
  if (!scope || !key || !keyPattern.test(key)) return { message: projectConstraintUsage };
  const previous = rows.find(row => row.scope === scope && row.key === key);
  const nextRows = rows.filter(row => row.scope !== scope || row.key !== key);
  if (removed) {
    if (!previous) return { message: "No active constraint with this scope and key." };
    return { ledger: { schemaVersion: 1, entries: nextRows }, changed: { key, scope, revision, expiresAt: asOf, supersedes: previous.revision },
      message: `Removed constraint ${key} (${scope}). Applies to future assignments.` };
  }
  if (!desired) return { message: projectConstraintUsage };
  const duration = Number(desired[3]) * unitMs[desired[4] as keyof typeof unitMs];
  const text = desired[5]!.trim();
  if (duration < 60_000 || duration > maxLifetimeMs || Buffer.byteLength(text) > 640) {
    return { message: "Use a duration of 1 minute through 7 days and an instruction no longer than 640 UTF-8 bytes." };
  }
  const changed = { key, scope, revision, expiresAt: asOf + duration, ...(previous && { supersedes: previous.revision }) };
  nextRows.push({ ...changed, text });
  if (nextRows.length > maxEntries || Buffer.byteLength(JSON.stringify(exportRows(nextRows))) > maxBytes) {
    return { message: "The active constraints are full. Remove an old constraint or shorten the instruction first." };
  }
  return { ledger: { schemaVersion: 1, entries: nextRows }, changed,
    message: `Saved constraint ${key} (${scope}) until ${new Date(changed.expiresAt).toISOString()}. Applies to future assignments.` };
}

export function projectConstraintPrefix(
  ledger: ProjectConstraintLedger | undefined, workspaceScope: string | undefined, asOf: number,
): string {
  const scope = workspaceScope ? canonicalScope(workspaceScope) : undefined;
  const active = live(ledger, asOf).filter(row => row.scope === "project" ||
    scope === "project" || Boolean(scope && (scope === row.scope || scope.startsWith(row.scope + "/") || row.scope.startsWith(scope + "/"))));
  if (ledger?.schemaVersion !== 1) return "";
  return `Current user-specified project constraints (scope is in the project's paths, not an authorization; Kernel grants still apply; this list replaces all earlier project constraint lists):\n${JSON.stringify(exportRows(active))}\n\nAssignment:\n`;
}

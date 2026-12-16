import {
  createPermissionRule,
  normalizePermissionMode,
  parsePermissionRule,
  proposeShellRule,
  type CodingPermissionPreset,
  type PermissionRule,
} from "@duya/agent-coding/permissions";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export interface StoredPermissionRule extends PermissionRule {
  readonly workspace?: string;
}

export interface CodingPermissionsStore {
  readonly version: 1;
  readonly defaultMode: CodingPermissionPreset;
  readonly rules: readonly StoredPermissionRule[];
}

const MAX_RULES = 512;
const MAX_FILE_BYTES = 256 * 1024;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function canonicalWorkspace(workspace: unknown): string | undefined {
  if (typeof workspace !== "string" || !workspace || workspace.length > 4096 || !isAbsolute(workspace) || workspace.includes("\0")) {
    return undefined;
  }
  try {
    return realpathSync(workspace);
  } catch {
    return workspace.replace(/\/+$/, "") || "/";
  }
}

function isRulePersistAllowed(rule: PermissionRule): boolean {
  if (rule.action === "deny") return true;
  if (rule.matcher.kind === "shell_prefix") {
    if (rule.matcher.prefix.length === 0) return false;
    const candidate = proposeShellRule(rule.matcher.prefix.join(" "));
    return Boolean(candidate?.allowPersist);
  }
  return true;
}

function parseStore(raw: unknown): CodingPermissionsStore {
  const obj = asRecord(raw);
  const defaultMode = normalizePermissionMode(obj.defaultMode) ?? "auto";
  const rawRules = Array.isArray(obj.rules) ? obj.rules : [];
  const seen = new Set<string>();
  const rules: StoredPermissionRule[] = [];
  for (const item of rawRules) {
    if (rules.length >= MAX_RULES) break;
    const base = parsePermissionRule(item);
    if (!base) continue;
    if (base.scope === "session") continue;
    const ws = canonicalWorkspace(asRecord(item).workspace);
    if (base.scope === "workspace" && !ws) continue;
    const dedupKey = `${base.id}::${base.scope === "workspace" ? ws : "global"}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    rules.push({
      ...base,
      ...(base.scope === "workspace" && ws ? { workspace: ws } : {}),
    });
  }
  return { version: 1, defaultMode, rules };
}

export function desktopCodingPermissions(dataDir: () => string) {
  const filePath = () => join(dataDir(), "coding-permissions.json");

  function readStore(): CodingPermissionsStore {
    let fd: number;
    try {
      fd = openSync(filePath(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, defaultMode: "auto", rules: [] };
      }
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > MAX_FILE_BYTES ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
      ) {
        throw new Error("Coding permissions file must be an owner-only local file.");
      }
      return parseStore(JSON.parse(readFileSync(fd, "utf8")));
    } finally {
      closeSync(fd);
    }
  }

  function writeStore(store: CodingPermissionsStore): void {
    const dir = dataDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = filePath();
    const temp = `${target}.${randomUUID()}`;
    try {
      writeFileSync(temp, JSON.stringify(store, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, target);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  function rulesForWorkspace(store: CodingPermissionsStore, workspace?: string): PermissionRule[] {
    const ws = canonicalWorkspace(workspace);
    return store.rules
      .filter((rule) => rule.scope === "global" || (rule.scope === "workspace" && ws && rule.workspace === ws))
      .map(({ workspace: _ws, ...rule }) => rule);
  }

  return function handle(operation: string, payload?: unknown) {
    const args = asRecord(payload);
    if (operation === "coding-permissions-load") {
      const store = readStore();
      const ws = canonicalWorkspace(args.workspace);
      return {
        defaultMode: store.defaultMode,
        rules: rulesForWorkspace(store, ws),
      };
    }
    if (operation === "coding-permissions-list") {
      const store = readStore();
      return {
        defaultMode: store.defaultMode,
        rules: store.rules,
      };
    }
    if (operation === "coding-permissions-set-default-mode") {
      const mode = normalizePermissionMode(args.mode);
      if (!mode) throw new Error("Invalid default permission mode.");
      const store = readStore();
      const next: CodingPermissionsStore = { ...store, defaultMode: mode };
      writeStore(next);
      return { defaultMode: next.defaultMode };
    }
    if (operation === "coding-permissions-add-rule") {
      const parsed = parsePermissionRule(args.rule);
      if (!parsed) throw new Error("Invalid permission rule.");
      const ws = canonicalWorkspace(args.workspace ?? asRecord(args.rule).workspace);
      const scope = parsed.scope === "workspace" && ws ? "workspace" : "global";
      const normalized = createPermissionRule(parsed.action, parsed.matcher, scope, parsed.label, parsed.createdAtMs || Date.now());
      if (!isRulePersistAllowed(normalized)) {
        throw new Error("This command pattern is too broad or risky to persist permanently.");
      }
      const store = readStore();
      const nextRule: StoredPermissionRule = {
        ...normalized,
        ...(scope === "workspace" && ws ? { workspace: ws } : {}),
      };
      const dedupKey = (r: StoredPermissionRule) => `${r.id}::${r.scope === "workspace" ? r.workspace : "global"}`;
      const targetKey = dedupKey(nextRule);
      const filtered = store.rules.filter((r) => dedupKey(r) !== targetKey);
      if (filtered.length >= MAX_RULES) {
        throw new Error("Maximum persisted permission rule count reached.");
      }
      const next: CodingPermissionsStore = {
        ...store,
        rules: [...filtered, nextRule],
      };
      writeStore(next);
      return {
        defaultMode: next.defaultMode,
        rules: rulesForWorkspace(next, ws),
      };
    }
    if (operation === "coding-permissions-remove-rule") {
      const id = typeof args.id === "string" ? args.id : "";
      if (!id) throw new Error("Missing rule ID.");
      const ws = canonicalWorkspace(args.workspace);
      const scope = args.scope === "workspace" || args.scope === "global" ? args.scope : undefined;
      const store = readStore();
      const nextRules = store.rules.filter((rule) => {
        if (rule.id !== id) return true;
        if (scope && rule.scope !== scope) return true;
        if (ws && rule.scope === "workspace" && rule.workspace !== ws) return true;
        return false;
      });
      const next: CodingPermissionsStore = { ...store, rules: nextRules };
      writeStore(next);
      return {
        defaultMode: next.defaultMode,
        rules: next.rules,
      };
    }
    throw new Error(`Unsupported permission operation: ${operation}`);
  };
}

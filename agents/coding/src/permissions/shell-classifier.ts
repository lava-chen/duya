import {
  CANONICAL_BASH_SCRIPT_PREFIX,
  CANONICAL_POWERSHELL_SCRIPT_PREFIX,
  canonicalizeCommandForApproval,
} from "./command-canonicalization.js";
import { createPermissionRule, type ProposedPermissionRule } from "./types.js";

export {
  CANONICAL_BASH_SCRIPT_PREFIX,
  CANONICAL_POWERSHELL_SCRIPT_PREFIX,
  canonicalizeCommandForApproval,
};

export type ShellRiskLevel = "read_only" | "workspace_dev" | "destructive";

export interface ShellClassification {
  readonly risk: ShellRiskLevel;
  readonly opaque: boolean;
  readonly segments: readonly (readonly string[])[];
  readonly reason: string;
}

const READ_ONLY_PROGRAMS = new Set([
  "ls", "ll", "la", "dir", "vdir",
  "pwd", "echo", "printf", "cat", "tac", "head", "tail", "wc", "nl", "fold", "fmt",
  "file", "stat", "which", "whereis", "type", "command", "uname", "hostname", "whoami",
  "id", "groups", "date", "cal", "uptime", "env", "printenv", "locale",
  "true", "false", "test", "[", "expr",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "fdfind", "tree", "locate",
  "diff", "cmp", "comm", "colordiff", "sort", "uniq", "cut", "paste", "join", "tr", "rev", "strings",
  "jq", "yq", "realpath", "dirname", "basename", "readlink", "du", "df", "free",
  "ps", "pgrep", "lsof", "ss", "md5sum", "sha1sum", "sha256sum", "sha512sum", "cksum", "b2sum",
  "base64", "hexdump", "od", "xxd",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote",
  "blame", "annotate", "grep", "describe", "shortlog", "symbolic-ref", "merge-base",
  "cat-file", "check-ignore", "check-attr", "count-objects", "for-each-ref", "show-ref",
  "name-rev", "whatchanged", "verify-commit", "verify-tag",
]);

const DESTRUCTIVE_GIT_SUBCOMMANDS = new Set([
  "push", "reset", "clean", "rebase", "filter-branch", "filter-repo", "gc", "prune",
]);

const DESTRUCTIVE_PROGRAMS = new Set([
  "shred", "mkfs", "fdisk", "parted", "dd", "wipefs",
  "sudo", "su", "doas", "pkexec",
  "systemctl", "service", "reboot", "shutdown", "poweroff", "halt",
  "kill", "killall", "pkill",
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat", "socat", "telnet", "ftp",
  "docker", "podman", "kubectl", "helm",
  "apt", "apt-get", "dnf", "yum", "pacman", "apk", "brew", "snap",
]);

const SHELL_INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "ash",
]);

const NON_PERSISTABLE_PROGRAMS = new Set([
  ...SHELL_INTERPRETERS,
  ...DESTRUCTIVE_PROGRAMS,
  "rm", "rmdir", "unlink", "mv", "chmod", "chown", "chgrp",
  "eval", "exec", "source", ".",
  "python", "python3", "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "lua", "awk", "sed",
  "env", "xargs", "nohup", "timeout",
]);

const SUBCOMMAND_PROGRAMS = new Set([
  "git", "cargo", "npm", "pnpm", "yarn", "bun", "npx", "pnpx",
  "go", "gh", "uv", "poetry", "pip", "pip3", "make", "just",
  "docker", "podman", "kubectl", "rustup", "dotnet", "gradle", "mvn",
]);

const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);

const WRAPPERS = new Set(["command", "time", "nice", "nohup"]);

interface TokenizeResult {
  readonly segments: string[][];
  readonly opaque: boolean;
  readonly hasRedirection: boolean;
  readonly reason?: string;
}

const SAFE_DEV_NULL_RE = /^(?:\d?>+|&>>?|<>)\s*\/dev\/null$/;
const SAFE_FD_DUP_RE = /^[12]>&[12]$/;

function isSafeRedirection(token: string, nextToken: string | undefined): { safe: boolean; consumeNext: boolean } {
  if (SAFE_FD_DUP_RE.test(token)) return { safe: true, consumeNext: false };
  if (SAFE_DEV_NULL_RE.test(token)) return { safe: true, consumeNext: false };
  if (/^(?:\d?>+|&>>?|<>)$/.test(token) && nextToken === "/dev/null") {
    return { safe: true, consumeNext: true };
  }
  return { safe: false, consumeNext: false };
}

function tokenizePosix(command: string): TokenizeResult {
  const segments: string[][] = [[]];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let opaque = false;
  let hasRedirection = false;
  let reason: string | undefined;

  const pushToken = () => {
    if (hasToken || current.length > 0) {
      segments[segments.length - 1]!.push(current);
      current = "";
      hasToken = false;
    }
  };
  const splitSegment = () => {
    pushToken();
    if (segments[segments.length - 1]!.length > 0) {
      segments.push([]);
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 >= command.length) {
          opaque = true;
          reason = "Trailing escape inside quotes";
          break;
        }
        current += command[++i]!;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        opaque = true;
        reason = "Command substitution requires approval";
        break;
      }
      current += ch;
      continue;
    }

    // Unquoted mode
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= command.length) {
        opaque = true;
        reason = "Trailing backslash in command";
        break;
      }
      current += command[++i]!;
      hasToken = true;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(") || ((ch === "<" || ch === ">") && next === "(")) {
      opaque = true;
      reason = "Command or process substitution requires approval";
      break;
    }
    if (ch === "#" && !hasToken && current.length === 0) {
      while (i < command.length && command[i] !== "\n") i++;
      splitSegment();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      continue;
    }
    if (ch === "\n" || ch === ";") {
      splitSegment();
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      splitSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      splitSegment();
      continue;
    }
    if (ch === "&") {
      if (next === ">") {
        pushToken();
        current = next === ">" && command[i + 2] === ">" ? "&>>" : "&>";
        hasToken = true;
        i += current.length - 1;
        pushToken();
        continue;
      }
      // Background '&' operator
      opaque = true;
      reason = "Background shell operator requires approval";
      break;
    }
    if (ch === ">" || ch === "<") {
      // Check fd duplication like 2>&1 or 1>&2 attached to previous digit
      if (ch === ">" && current.length === 1 && (current === "1" || current === "2") && next === "&" && (command[i + 2] === "1" || command[i + 2] === "2")) {
        current += `>&${command[i + 2]!}`;
        i += 2;
        pushToken();
        continue;
      }
      if (ch === ">" && (current === "1" || current === "2")) {
        const op = next === ">" ? `${current}>>` : `${current}>`;
        current = op;
        hasToken = true;
        if (next === ">") i++;
        pushToken();
        continue;
      }
      pushToken();
      if ((ch === ">" && next === ">") || (ch === "<" && next === ">") || (ch === "<" && next === "<")) {
        if (ch === "<" && next === "<") {
          opaque = true;
          reason = "Heredoc or here-string requires approval";
          break;
        }
        current = `${ch}${next}`;
        i++;
      } else {
        current = ch;
      }
      hasToken = true;
      pushToken();
      continue;
    }

    current += ch;
    hasToken = true;
  }

  pushToken();
  if (quote !== null) {
    opaque = true;
    reason = "Unclosed quote in command";
  }

  const cleaned: string[][] = [];
  for (const rawSeg of segments) {
    if (rawSeg.length === 0) continue;
    const out: string[] = [];
    for (let idx = 0; idx < rawSeg.length; idx++) {
      const tok = rawSeg[idx]!;
      if (/^(?:\d?>+|&>>?|<>|<)/.test(tok)) {
        hasRedirection = true;
        if (tok.startsWith("<") && tok !== "<>") {
          // Input redirection like `< file` or `</dev/null` is non-mutating, skip target token check if separate
          if (tok === "<") idx++;
          continue;
        }
        const check = isSafeRedirection(tok, rawSeg[idx + 1]);
        if (!check.safe) {
          opaque = true;
          reason ??= "Output redirection requires approval";
        }
        if (check.consumeNext) idx++;
        continue;
      }
      out.push(tok);
    }
    if (out.length > 0) cleaned.push(out);
  }

  return { segments: cleaned, opaque, hasRedirection, reason };
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function programBasename(token: string): string {
  const idx = token.lastIndexOf("/");
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function peelWrappers(tokens: readonly string[]): { words: string[]; opaque: boolean; reason?: string } {
  let idx = 0;
  while (idx < tokens.length && isEnvAssignment(tokens[idx]!)) idx++;
  while (idx < tokens.length) {
    const base = programBasename(tokens[idx]!);
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "-S" || arg === "--split-string") {
          return { words: tokens.slice(idx), opaque: true, reason: "env -S requires approval" };
        }
        if (arg.startsWith("-") || isEnvAssignment(arg)) {
          if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") idx++;
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        if (tokens[idx] === "-s" || tokens[idx] === "--signal" || tokens[idx] === "-k" || tokens[idx] === "--kill-after") idx++;
        idx++;
      }
      if (idx < tokens.length) idx++; // duration argument
      continue;
    }
    if (base === "nice") {
      idx++;
      if (idx < tokens.length && (tokens[idx] === "-n" || tokens[idx] === "--adjustment")) idx += 2;
      else if (idx < tokens.length && /^-\d+$/.test(tokens[idx]!)) idx++;
      continue;
    }
    if (WRAPPERS.has(base)) {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
      continue;
    }
    break;
  }
  return { words: tokens.slice(idx), opaque: false };
}

function isVersionOrHelpOnly(words: readonly string[]): boolean {
  return words.length >= 2 && words.slice(1).every((arg) =>
    arg === "--version" || arg === "-v" || arg === "-V" || arg === "--help" || arg === "-h",
  );
}

function classifyGitSegment(words: readonly string[]): { risk: ShellRiskLevel; reason: string } {
  // Skip global git flags like -C <dir>, -c <k=v>, --no-pager
  let i = 1;
  while (i < words.length) {
    const arg = words[i]!;
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      if (arg === "--version" || arg === "--help" || arg === "-v" || arg === "-h") {
        return { risk: "read_only", reason: "Read-only git inspection" };
      }
      i++;
      continue;
    }
    break;
  }
  const sub = words[i];
  if (!sub) return { risk: "read_only", reason: "Read-only git command" };
  const rest = words.slice(i + 1);

  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
    return { risk: "read_only", reason: `Read-only git ${sub}` };
  }
  if (sub === "branch") {
    const mutates = rest.some((a) => ["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy"].includes(a));
    if (!mutates && (rest.length === 0 || rest.every((a) => a.startsWith("-") && !a.startsWith("--set-upstream")))) {
      return { risk: "read_only", reason: "Read-only git branch listing" };
    }
    if (rest.includes("-D")) return { risk: "destructive", reason: "Force deleting a git branch" };
    return { risk: "workspace_dev", reason: "Git branch operation" };
  }
  if (sub === "tag") {
    const mutates = rest.some((a) => ["-d", "--delete", "-a", "-s", "-f", "--force"].includes(a)) ||
      (rest.length > 0 && !rest.every((a) => a.startsWith("-")));
    return mutates
      ? { risk: "workspace_dev", reason: "Git tag modification" }
      : { risk: "read_only", reason: "Read-only git tag listing" };
  }
  if (sub === "config") {
    const readonly = rest.some((a) => ["--get", "--get-all", "--list", "-l", "--show-origin"].includes(a)) &&
      !rest.some((a) => ["--unset", "--unset-all", "--add", "--replace-all", "--remove-section"].includes(a));
    return readonly
      ? { risk: "read_only", reason: "Read-only git config" }
      : { risk: "workspace_dev", reason: "Git config modification" };
  }
  if (sub === "remote") {
    const mutates = rest.some((a) => ["add", "remove", "rm", "rename", "set-url", "set-head", "prune"].includes(a));
    return mutates
      ? { risk: "workspace_dev", reason: "Git remote modification" }
      : { risk: "read_only", reason: "Read-only git remote inspection" };
  }
  if (sub === "stash" && (rest[0] === "list" || rest[0] === "show")) {
    return { risk: "read_only", reason: `Read-only git stash ${rest[0]}` };
  }
  if (sub === "worktree" && rest[0] === "list") {
    return { risk: "read_only", reason: "Read-only git worktree list" };
  }
  if (DESTRUCTIVE_GIT_SUBCOMMANDS.has(sub)) {
    return { risk: "destructive", reason: `Potentially destructive git ${sub}` };
  }
  if (sub === "checkout" || sub === "restore") {
    if (rest.includes("--") || rest.includes(".") || rest.includes("--worktree") || rest.includes("-f") || rest.includes("--force")) {
      return { risk: "destructive", reason: `Discarding working tree changes with git ${sub}` };
    }
  }
  return { risk: "workspace_dev", reason: `Workspace git ${sub}` };
}

function canonicalizeSegment(words: readonly string[]): {
  words: readonly string[];
  opaque: boolean;
  reason?: string;
} {
  const canonical = canonicalizeCommandForApproval(words);
  if (canonical[0] === CANONICAL_BASH_SCRIPT_PREFIX) {
    return {
      words: canonical,
      opaque: true,
      reason: "Complex wrapped shell script requires approval",
    };
  }
  if (canonical[0] === CANONICAL_POWERSHELL_SCRIPT_PREFIX) {
    return {
      words: canonical,
      opaque: true,
      reason: "Wrapped PowerShell script requires approval",
    };
  }
  return { words: canonical, opaque: false };
}

function classifySegment(words: readonly string[]): { risk: ShellRiskLevel; opaque: boolean; reason: string } {
  const canonical = canonicalizeSegment(words);
  if (canonical.opaque) {
    return { risk: "destructive", opaque: true, reason: canonical.reason ?? "Complex wrapper requires approval" };
  }
  const peeled = peelWrappers(canonical.words);
  if (peeled.opaque) {
    return { risk: "destructive", opaque: true, reason: peeled.reason ?? "Complex wrapper requires approval" };
  }
  const actual = peeled.words;
  if (actual.length === 0) {
    return { risk: "read_only", opaque: false, reason: "Environment assignment only" };
  }
  const prog = programBasename(actual[0]!);
  const rest = actual.slice(1);

  if (SHELL_INTERPRETERS.has(prog) || prog === "eval" || prog === "exec" || prog === "source" || prog === ".") {
    return { risk: "destructive", opaque: true, reason: `Nested shell invocation (${prog}) requires approval` };
  }
  if (prog === "xargs") {
    return { risk: "destructive", opaque: true, reason: "xargs command dispatch requires approval" };
  }

  if (prog === "git") {
    return { ...classifyGitSegment(actual), opaque: false };
  }
  if (prog === "find") {
    const mutating = rest.some((a) =>
      ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a),
    );
    return mutating
      ? { risk: "destructive", opaque: false, reason: "find with command execution or delete" }
      : { risk: "read_only", opaque: false, reason: "Read-only find search" };
  }
  if (prog === "sed") {
    const inPlace = rest.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="));
    return inPlace
      ? { risk: "workspace_dev", opaque: false, reason: "In-place sed edit" }
      : { risk: "read_only", opaque: false, reason: "Read-only sed stream filter" };
  }
  if (READ_ONLY_PROGRAMS.has(prog)) {
    return { risk: "read_only", opaque: false, reason: `Read-only command (${prog})` };
  }
  if (isVersionOrHelpOnly(actual)) {
    return { risk: "read_only", opaque: false, reason: `Version/help check (${prog})` };
  }

  if (prog === "rm") {
    const recursiveOrForce = rest.some((a) => a.startsWith("-") && (a.includes("r") || a.includes("R") || a.includes("f")));
    const dangerousTarget = rest.some((a) => a === "/" || a === "/*" || a === "~" || a === ".." || a.startsWith("/etc") || a.startsWith("/usr"));
    return recursiveOrForce || dangerousTarget
      ? { risk: "destructive", opaque: false, reason: "Recursive or forced deletion (rm)" }
      : { risk: "workspace_dev", opaque: false, reason: "File deletion (rm)" };
  }
  if (prog === "chmod" || prog === "chown" || prog === "chgrp") {
    const recursive = rest.some((a) => a === "-R" || a === "--recursive");
    return recursive
      ? { risk: "destructive", opaque: false, reason: `Recursive ${prog}` }
      : { risk: "workspace_dev", opaque: false, reason: `Permission change (${prog})` };
  }
  if (DESTRUCTIVE_PROGRAMS.has(prog)) {
    return { risk: "destructive", opaque: false, reason: `High-risk or network command (${prog})` };
  }
  if (PACKAGE_RUNNERS.has(prog)) {
    const sub = rest.find((a) => !a.startsWith("-"));
    if (sub && ["install", "i", "ci", "add", "remove", "uninstall", "publish", "login"].includes(sub)) {
      return { risk: "destructive", opaque: false, reason: `Package install or publish (${prog} ${sub})` };
    }
  }
  if (prog === "cargo" && rest[0] === "publish") {
    return { risk: "destructive", opaque: false, reason: "Cargo publish requires approval" };
  }
  if ((prog === "pip" || prog === "pip3") && rest[0] === "install") {
    return { risk: "destructive", opaque: false, reason: "Package install requires approval" };
  }

  return { risk: "workspace_dev", opaque: false, reason: `Workspace command (${prog})` };
}

export function classifyShellCommand(command: string): ShellClassification {
  const trimmed = command.trim();
  if (!trimmed) {
    return { risk: "read_only", opaque: false, segments: [], reason: "Empty command" };
  }
  const tokenized = tokenizePosix(trimmed);
  if (tokenized.opaque) {
    return {
      risk: "destructive",
      opaque: true,
      segments: tokenized.segments,
      reason: tokenized.reason ?? "Complex shell syntax requires approval",
    };
  }
  if (tokenized.segments.length === 0) {
    return { risk: "read_only", opaque: false, segments: [], reason: "No executable segments" };
  }

  let worstRisk: ShellRiskLevel = "read_only";
  let worstReason = "Read-only shell command";
  let opaque = false;
  const rank: Record<ShellRiskLevel, number> = { read_only: 0, workspace_dev: 1, destructive: 2 };

  for (const seg of tokenized.segments) {
    const res = classifySegment(seg);
    if (res.opaque) opaque = true;
    if (rank[res.risk] > rank[worstRisk]) {
      worstRisk = res.risk;
      worstReason = res.reason;
    }
  }

  return { risk: worstRisk, opaque, segments: tokenized.segments, reason: worstReason };
}

function prefixTokensForSegment(words: readonly string[]): string[] | undefined {
  const peeled = peelWrappers(words);
  if (peeled.opaque || peeled.words.length === 0) return undefined;
  const actual = peeled.words;
  const prog = programBasename(actual[0]!);
  if (NON_PERSISTABLE_PROGRAMS.has(prog)) return undefined;
  if (prog === "git" && DESTRUCTIVE_GIT_SUBCOMMANDS.has(actual[1] ?? "")) return undefined;

  if (PACKAGE_RUNNERS.has(prog) && actual[1] === "run" && actual[2] && !actual[2].startsWith("-")) {
    return [actual[0]!, actual[1]!, actual[2]!];
  }
  if (SUBCOMMAND_PROGRAMS.has(prog) && actual[1] && !actual[1].startsWith("-")) {
    return [actual[0]!, actual[1]!];
  }
  return [actual[0]!];
}

export function proposeShellRule(command: string): ProposedPermissionRule | undefined {
  const tokenized = tokenizePosix(command.trim());
  if (tokenized.opaque || tokenized.hasRedirection || tokenized.segments.length !== 1) {
    return undefined;
  }
  const segment = tokenized.segments[0]!;
  const prefix = prefixTokensForSegment(segment);
  if (!prefix) {
    const peeled = peelWrappers(segment);
    const first = peeled.words[0];
    if (!first) return undefined;
    const label = actualLabel(segment.slice(0, Math.min(2, segment.length)));
    return {
      matcher: { kind: "shell_prefix", prefix: segment.slice(0, Math.min(2, segment.length)) },
      label,
      allowPersist: false,
    };
  }
  return {
    matcher: { kind: "shell_prefix", prefix },
    label: `${prefix.join(" ")} *`,
    allowPersist: true,
  };
}

function actualLabel(tokens: readonly string[]): string {
  return tokens.length > 0 ? `${tokens.join(" ")} *` : "command";
}

/**
 * Checks whether a command matches a remembered shell prefix.
 * Every chained segment must either match the prefix or be read-only,
 * and opaque constructs never match, preventing `cargo test && rm -rf /` bypasses.
 */
export function matchesShellPrefix(command: string, prefix: readonly string[]): boolean {
  if (prefix.length === 0) return false;
  const tokenized = tokenizePosix(command.trim());
  if (tokenized.opaque || tokenized.segments.length === 0) {
    return false;
  }
  let matchedAny = false;
  for (const seg of tokenized.segments) {
    const canonical = canonicalizeSegment(seg);
    if (canonical.opaque) return false;
    const peeled = peelWrappers(canonical.words);
    if (peeled.opaque || peeled.words.length === 0) return false;
    const startsWithPrefix =
      peeled.words.length >= prefix.length &&
      prefix.every((tok, idx) => peeled.words[idx] === tok || (idx === 0 && programBasename(peeled.words[0]!) === programBasename(tok)));
    if (startsWithPrefix) {
      matchedAny = true;
      continue;
    }
    const segClass = classifySegment(seg);
    if (segClass.risk !== "read_only") return false;
  }
  return matchedAny;
}

export function createProposedShellSessionRule(command: string, now = Date.now()) {
  const proposed = proposeShellRule(command);
  if (!proposed) return undefined;
  return createPermissionRule("allow", proposed.matcher, "session", proposed.label, now);
}

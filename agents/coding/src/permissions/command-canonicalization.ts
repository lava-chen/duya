export const CANONICAL_BASH_SCRIPT_PREFIX = "__duya_shell_script__";
export const CANONICAL_POWERSHELL_SCRIPT_PREFIX = "__duya_powershell_script__";

const POSIX_SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "ash",
]);

const POWERSHELL_INTERPRETERS = new Set([
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);

const BENIGN_POWERSHELL_FLAGS = new Set([
  "-noprofile",
  "-nop",
  "-noninteractive",
  "-noni",
  "-nologo",
  "-nol",
]);

// Reject shell operators, redirections, substitutions, and multiline breaks
// conservatively so approval keys never collapse distinct shell semantics.
const UNSAFE_SCRIPT_CHAR_RE = /[;&|><$`\n\r]/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function programBasename(token: string): string {
  const slashIdx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return slashIdx >= 0 ? token.slice(slashIdx + 1) : token;
}

function stripPlainEnvPrefix(argv: readonly string[]): readonly string[] {
  if (argv.length === 0) return argv;
  if (programBasename(argv[0]!) !== "env") return argv;
  // Only strip bare `env` (or `env --`); keep env flags or KEY=VALUE mutations
  // visible so approvals cannot hide environment changes.
  if (argv[1] === "--") return argv.slice(2);
  if (argv.length >= 2 && !argv[1]!.startsWith("-") && !ENV_ASSIGNMENT_RE.test(argv[1]!)) {
    return argv.slice(1);
  }
  return argv;
}

interface ParsedShellWrapper {
  readonly flag: string;
  readonly script: string;
}

function parsePosixShellWrapper(argv: readonly string[]): ParsedShellWrapper | undefined {
  if (argv.length < 3) return undefined;
  const base = programBasename(argv[0]!);
  if (!POSIX_SHELL_INTERPRETERS.has(base)) return undefined;

  let hasLogin = false;
  let idx = 1;
  while (idx < argv.length) {
    const arg = argv[idx]!;
    if (arg === "-l" || arg === "--login") {
      hasLogin = true;
      idx++;
      continue;
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
      // Only unwrap when there is exactly one script argument and no extra
      // positional arguments ($0, $1, ...) that would change execution meaning.
      if (idx + 2 !== argv.length) return undefined;
      const script = argv[idx + 1]!;
      const flag = hasLogin && !arg.includes("l") ? `-l${arg.slice(1)}` : arg;
      return { flag, script };
    }
    return undefined;
  }
  return undefined;
}

function parsePowerShellWrapper(argv: readonly string[]): string | undefined {
  if (argv.length < 3) return undefined;
  const base = programBasename(argv[0]!).toLowerCase();
  if (!POWERSHELL_INTERPRETERS.has(base)) return undefined;

  let idx = 1;
  while (idx < argv.length) {
    const lower = argv[idx]!.toLowerCase();
    if (BENIGN_POWERSHELL_FLAGS.has(lower)) {
      idx++;
      continue;
    }
    if (lower === "-command" || lower === "-c") {
      const rest = argv.slice(idx + 1);
      if (rest.length === 0) return undefined;
      return rest.length === 1 ? rest[0]! : rest.join(" ");
    }
    return undefined;
  }
  return undefined;
}

/**
 * Tokenizes a single plain POSIX command with no shell operators, redirections,
 * substitutions, comments, or subshells. Returns undefined whenever bash could
 * interpret the script differently from direct execve(argv).
 */
function tokenizePlainCommand(script: string): string[] | undefined {
  if (script.length === 0 || UNSAFE_SCRIPT_CHAR_RE.test(script)) {
    return undefined;
  }

  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;

    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 >= script.length) return undefined;
        const next = script[i + 1]!;
        // Match POSIX double-quote escaping rules so literal backslashes stay intact.
        if (next === '"' || next === "\\") {
          current += next;
          i++;
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    // Unquoted mode
    if (ch === " " || ch === "\t") {
      pushToken();
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= script.length) return undefined;
      current += script[++i]!;
      hasToken = true;
      continue;
    }
    // Unquoted subshell/brace-group tokens and comments change command structure.
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return undefined;
    }
    if (ch === "#" && !hasToken) {
      return undefined;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) return undefined;
  pushToken();
  if (tokens.length === 0) return undefined;
  if (ENV_ASSIGNMENT_RE.test(tokens[0]!)) return undefined;

  return tokens;
}

/**
 * Normalizes command argv for approval matching and rule persistence.
 * Simple single commands wrapped in a POSIX shell are unwrapped to tokenized
 * argv so `/bin/bash -lc "git status"` and `sh -c "git status"` share one key.
 * Complex shell scripts and PowerShell wrappers retain explicit sentinel prefixes.
 */
export function canonicalizeCommandForApproval(argv: readonly string[]): string[] {
  if (argv.length === 0) return [];

  const unwrappedEnv = stripPlainEnvPrefix(argv);
  const posixWrapper = parsePosixShellWrapper(unwrappedEnv);
  if (posixWrapper) {
    const plain = tokenizePlainCommand(posixWrapper.script);
    if (plain) return plain;
    return [CANONICAL_BASH_SCRIPT_PREFIX, posixWrapper.flag, posixWrapper.script];
  }

  const psScript = parsePowerShellWrapper(unwrappedEnv);
  if (psScript !== undefined) {
    return [CANONICAL_POWERSHELL_SCRIPT_PREFIX, psScript];
  }

  return [...argv];
}

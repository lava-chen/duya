import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type PolicyDecision = "allow" | "deny" | "ask";
export type NetworkProtocol = "https" | "http";

export interface PrefixRule {
  readonly kind: "prefix_rule";
  readonly pattern: readonly string[];
  readonly decision: PolicyDecision;
  readonly line?: number;
}

export interface NetworkRule {
  readonly kind: "network_rule";
  readonly host: string;
  readonly protocol: NetworkProtocol;
  readonly decision: PolicyDecision;
  readonly line?: number;
}

export type PolicyRule = PrefixRule | NetworkRule;

export interface PolicyParseError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface ParsedPolicyFile {
  readonly rules: readonly PolicyRule[];
  readonly errors: readonly PolicyParseError[];
}

export interface NetworkRuleInput {
  readonly host: string;
  readonly protocol: NetworkProtocol;
  readonly decision: PolicyDecision;
}

export interface PolicyLockOptions {
  readonly timeoutMs?: number;
  readonly staleLockMs?: number;
}

const VALID_DECISIONS = new Set<string>(["allow", "deny", "ask"]);
const VALID_PROTOCOLS = new Set<string>(["https", "http"]);
const INVALID_HOST_RE = /[\s/?#@\u0000-\u001f\u007f]/;
const DECISION_PRIORITY: Record<PolicyDecision, number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;

class PolicyCursor {
  pos = 0;
  line = 1;
  col = 1;

  constructor(private readonly text: string) {}

  get done(): boolean {
    return this.pos >= this.text.length;
  }

  peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "";
  }

  advance(): string {
    const ch = this.text[this.pos++] ?? "";
    if (ch === "\n") {
      this.line++;
      this.col = 1;
    } else {
      this.col++;
    }
    return ch;
  }

  skipWhitespaceAndComments(): void {
    while (!this.done) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        this.advance();
        continue;
      }
      if (ch === "#") {
        while (!this.done && this.peek() !== "\n") {
          this.advance();
        }
        continue;
      }
      break;
    }
  }

  skipHorizontalWhitespace(): void {
    while (!this.done) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\r") {
        this.advance();
        continue;
      }
      break;
    }
  }

  skipToNextLine(): void {
    while (!this.done) {
      const ch = this.advance();
      if (ch === "\n") break;
    }
  }

  readIdent(): string {
    let out = "";
    while (!this.done && /[A-Za-z0-9_]/.test(this.peek())) {
      out += this.advance();
    }
    return out;
  }

  readString(): { value?: string; error?: PolicyParseError } {
    const startLine = this.line;
    const startCol = this.col;
    const quote = this.advance();
    let out = "";

    while (!this.done) {
      if (this.peek() === "\n") {
        // Leave the newline unconsumed so line-based error recovery does not skip the next rule.
        return {
          error: {
            line: startLine,
            column: startCol,
            message: "Unterminated string literal",
          },
        };
      }
      const ch = this.advance();
      if (ch === quote) {
        return { value: out };
      }
      if (ch === "\\") {
        if (this.done) {
          return {
            error: {
              line: this.line,
              column: this.col,
              message: "Unterminated escape sequence",
            },
          };
        }
        const escLine = this.line;
        const escCol = this.col;
        const esc = this.advance();
        switch (esc) {
          case "\\":
            out += "\\";
            break;
          case '"':
            out += '"';
            break;
          case "'":
            out += "'";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            let hex = "";
            for (let i = 0; i < 4; i++) {
              const digit = this.peek();
              if (!/^[0-9a-fA-F]$/.test(digit)) {
                return {
                  error: {
                    line: escLine,
                    column: escCol,
                    message: "Invalid unicode escape sequence",
                  },
                };
              }
              hex += this.advance();
            }
            out += String.fromCharCode(Number.parseInt(hex, 16));
            break;
          }
          default:
            return {
              error: {
                line: escLine,
                column: escCol,
                message: `Unsupported escape sequence \\${esc}`,
              },
            };
        }
        continue;
      }
      out += ch;
    }

    return {
      error: {
        line: startLine,
        column: startCol,
        message: "Unterminated string literal",
      },
    };
  }
}

function readStringArray(cursor: PolicyCursor): { values?: string[]; error?: PolicyParseError } {
  const startLine = cursor.line;
  const startCol = cursor.col;
  if (cursor.advance() !== "[") {
    return {
      error: { line: startLine, column: startCol, message: "Expected '[' to start array" },
    };
  }

  const values: string[] = [];
  cursor.skipWhitespaceAndComments();
  if (cursor.peek() === "]") {
    cursor.advance();
    return { values };
  }

  while (!cursor.done) {
    cursor.skipWhitespaceAndComments();
    const quote = cursor.peek();
    if (quote !== '"' && quote !== "'") {
      return {
        error: {
          line: cursor.line,
          column: cursor.col,
          message: "Expected string literal in pattern array",
        },
      };
    }
    const str = cursor.readString();
    if (str.error) return { error: str.error };
    values.push(str.value!);

    cursor.skipWhitespaceAndComments();
    const sep = cursor.peek();
    if (sep === ",") {
      cursor.advance();
      cursor.skipWhitespaceAndComments();
      // Allow trailing comma before closing bracket.
      if (cursor.peek() === "]") {
        cursor.advance();
        return { values };
      }
      continue;
    }
    if (sep === "]") {
      cursor.advance();
      return { values };
    }
    return {
      error: {
        line: cursor.line,
        column: cursor.col,
        message: `Expected ',' or ']' in array, found '${sep || "EOF"}'`,
      },
    };
  }

  return {
    error: { line: startLine, column: startCol, message: "Unterminated array literal" },
  };
}

type ArgValue =
  | { readonly kind: "string"; readonly value: string; readonly line: number; readonly column: number }
  | { readonly kind: "array"; readonly value: string[]; readonly line: number; readonly column: number };

function readCallArgs(cursor: PolicyCursor): { args?: Map<string, ArgValue>; error?: PolicyParseError } {
  const openLine = cursor.line;
  const openCol = cursor.col;
  if (cursor.advance() !== "(") {
    return {
      error: { line: openLine, column: openCol, message: "Expected '(' after rule name" },
    };
  }

  const args = new Map<string, ArgValue>();
  cursor.skipWhitespaceAndComments();
  if (cursor.peek() === ")") {
    cursor.advance();
    return { args };
  }

  while (!cursor.done) {
    cursor.skipWhitespaceAndComments();
    const keyLine = cursor.line;
    const keyCol = cursor.col;
    const key = cursor.readIdent();
    if (!key) {
      return {
        error: {
          line: keyLine,
          column: keyCol,
          message: "Expected keyword argument name",
        },
      };
    }
    if (args.has(key)) {
      return {
        error: {
          line: keyLine,
          column: keyCol,
          message: `Duplicate keyword argument '${key}'`,
        },
      };
    }

    cursor.skipWhitespaceAndComments();
    if (cursor.peek() !== "=") {
      return {
        error: {
          line: cursor.line,
          column: cursor.col,
          message: `Expected '=' after argument '${key}'`,
        },
      };
    }
    cursor.advance();
    cursor.skipWhitespaceAndComments();

    const valLine = cursor.line;
    const valCol = cursor.col;
    const next = cursor.peek();
    if (next === '"' || next === "'") {
      const str = cursor.readString();
      if (str.error) return { error: str.error };
      args.set(key, { kind: "string", value: str.value!, line: valLine, column: valCol });
    } else if (next === "[") {
      const arr = readStringArray(cursor);
      if (arr.error) return { error: arr.error };
      args.set(key, { kind: "array", value: arr.values!, line: valLine, column: valCol });
    } else {
      return {
        error: {
          line: valLine,
          column: valCol,
          message: `Expected string or array value for '${key}'`,
        },
      };
    }

    cursor.skipWhitespaceAndComments();
    const sep = cursor.peek();
    if (sep === ",") {
      cursor.advance();
      cursor.skipWhitespaceAndComments();
      if (cursor.peek() === ")") {
        cursor.advance();
        return { args };
      }
      continue;
    }
    if (sep === ")") {
      cursor.advance();
      return { args };
    }
    return {
      error: {
        line: cursor.line,
        column: cursor.col,
        message: `Expected ',' or ')' in rule call, found '${sep || "EOF"}'`,
      },
    };
  }

  return {
    error: { line: openLine, column: openCol, message: "Unterminated rule call" },
  };
}

function validateHost(host: string): string | undefined {
  if (host.length === 0 || INVALID_HOST_RE.test(host)) return undefined;
  return host.toLowerCase();
}

function buildRule(
  name: string,
  line: number,
  col: number,
  args: Map<string, ArgValue>,
): { rule?: PolicyRule; error?: PolicyParseError } {
  if (name === "prefix_rule") {
    for (const key of args.keys()) {
      if (key !== "pattern" && key !== "decision") {
        const arg = args.get(key)!;
        return {
          error: {
            line: arg.line,
            column: arg.column,
            message: `Unknown argument '${key}' for prefix_rule`,
          },
        };
      }
    }
    const patternArg = args.get("pattern");
    const decisionArg = args.get("decision");
    if (!patternArg || patternArg.kind !== "array") {
      return {
        error: { line, column: col, message: "prefix_rule requires array argument 'pattern'" },
      };
    }
    if (patternArg.value.length === 0 || patternArg.value.some((tok) => tok.length === 0)) {
      return {
        error: {
          line: patternArg.line,
          column: patternArg.column,
          message: "prefix_rule 'pattern' must be a non-empty array of non-empty strings",
        },
      };
    }
    if (!decisionArg || decisionArg.kind !== "string" || !VALID_DECISIONS.has(decisionArg.value)) {
      return {
        error: {
          line: decisionArg?.line ?? line,
          column: decisionArg?.column ?? col,
          message: "prefix_rule requires 'decision' to be 'allow', 'deny', or 'ask'",
        },
      };
    }
    return {
      rule: {
        kind: "prefix_rule",
        pattern: patternArg.value,
        decision: decisionArg.value as PolicyDecision,
        line,
      },
    };
  }

  if (name === "network_rule") {
    for (const key of args.keys()) {
      if (key !== "host" && key !== "protocol" && key !== "decision") {
        const arg = args.get(key)!;
        return {
          error: {
            line: arg.line,
            column: arg.column,
            message: `Unknown argument '${key}' for network_rule`,
          },
        };
      }
    }
    const hostArg = args.get("host");
    const protocolArg = args.get("protocol");
    const decisionArg = args.get("decision");
    if (!hostArg || hostArg.kind !== "string") {
      return {
        error: { line, column: col, message: "network_rule requires string argument 'host'" },
      };
    }
    const normalizedHost = validateHost(hostArg.value);
    if (!normalizedHost) {
      return {
        error: {
          line: hostArg.line,
          column: hostArg.column,
          message: `Invalid network_rule host '${hostArg.value}'`,
        },
      };
    }
    if (!protocolArg || protocolArg.kind !== "string" || !VALID_PROTOCOLS.has(protocolArg.value)) {
      return {
        error: {
          line: protocolArg?.line ?? line,
          column: protocolArg?.column ?? col,
          message: "network_rule requires 'protocol' to be 'https' or 'http'",
        },
      };
    }
    if (!decisionArg || decisionArg.kind !== "string" || !VALID_DECISIONS.has(decisionArg.value)) {
      return {
        error: {
          line: decisionArg?.line ?? line,
          column: decisionArg?.column ?? col,
          message: "network_rule requires 'decision' to be 'allow', 'deny', or 'ask'",
        },
      };
    }
    return {
      rule: {
        kind: "network_rule",
        host: normalizedHost,
        protocol: protocolArg.value as NetworkProtocol,
        decision: decisionArg.value as PolicyDecision,
        line,
      },
    };
  }

  return {
    error: { line, column: col, message: `Unknown rule type '${name}'` },
  };
}

/**
 * Parses an auditable policy file containing `prefix_rule(...)` and
 * `network_rule(...)` entries. Errors include 1-based line and column numbers,
 * and parsing continues across lines so callers can report every invalid entry.
 */
export function parsePolicyFile(text: string): ParsedPolicyFile {
  const cursor = new PolicyCursor(text);
  const rules: PolicyRule[] = [];
  const errors: PolicyParseError[] = [];

  while (!cursor.done) {
    cursor.skipWhitespaceAndComments();
    if (cursor.done) break;

    const startLine = cursor.line;
    const startCol = cursor.col;
    const name = cursor.readIdent();
    if (!name) {
      errors.push({
        line: startLine,
        column: startCol,
        message: `Unexpected character '${cursor.peek()}'`,
      });
      cursor.skipToNextLine();
      continue;
    }

    cursor.skipHorizontalWhitespace();
    if (cursor.peek() !== "(") {
      errors.push({
        line: cursor.line,
        column: cursor.col,
        message: `Expected '(' after '${name}'`,
      });
      cursor.skipToNextLine();
      continue;
    }

    const parsedArgs = readCallArgs(cursor);
    if (parsedArgs.error) {
      errors.push(parsedArgs.error);
      cursor.skipToNextLine();
      continue;
    }

    // Reject trailing non-comment tokens on the same line to keep rules auditable.
    cursor.skipHorizontalWhitespace();
    if (!cursor.done && cursor.peek() !== "\n" && cursor.peek() !== "#") {
      errors.push({
        line: cursor.line,
        column: cursor.col,
        message: `Unexpected trailing token '${cursor.peek()}' after rule call`,
      });
      cursor.skipToNextLine();
      continue;
    }

    const built = buildRule(name, startLine, startCol, parsedArgs.args!);
    if (built.error) {
      errors.push(built.error);
      continue;
    }
    rules.push(built.rule!);
  }

  return { rules, errors };
}

function pickHigherPrecedence(
  current: PolicyDecision | undefined,
  candidate: PolicyDecision,
): PolicyDecision {
  if (!current || DECISION_PRIORITY[candidate] > DECISION_PRIORITY[current]) {
    return candidate;
  }
  return current;
}

/**
 * Evaluates prefix rules against tokenized argv using exact token prefix matching.
 * Precedence across all matching rules is strictly `deny` > `ask` > `allow`.
 */
export function evaluatePrefixRule(
  rules: readonly PolicyRule[],
  argv: readonly string[],
): PolicyDecision | undefined {
  if (argv.length === 0) return undefined;
  let decision: PolicyDecision | undefined;
  for (const rule of rules) {
    if (rule.kind !== "prefix_rule") continue;
    if (argv.length < rule.pattern.length) continue;
    if (rule.pattern.every((tok, idx) => argv[idx] === tok)) {
      decision = pickHigherPrecedence(decision, rule.decision);
      if (decision === "deny") return "deny";
    }
  }
  return decision;
}

/**
 * Evaluates network rules for an exact (case-insensitive) host and protocol.
 * Precedence across all matching rules is strictly `deny` > `ask` > `allow`.
 */
export function evaluateNetworkRule(
  rules: readonly PolicyRule[],
  host: string,
  protocol: NetworkProtocol,
): PolicyDecision | undefined {
  const normalizedHost = host.toLowerCase();
  let decision: PolicyDecision | undefined;
  for (const rule of rules) {
    if (rule.kind !== "network_rule") continue;
    if (rule.protocol !== protocol) continue;
    if (rule.host.toLowerCase() === normalizedHost) {
      decision = pickHigherPrecedence(decision, rule.decision);
      if (decision === "deny") return "deny";
    }
  }
  return decision;
}

export function formatPrefixRule(pattern: readonly string[], decision: PolicyDecision): string {
  const formattedPattern = pattern.map((tok) => JSON.stringify(tok)).join(", ");
  return `prefix_rule(pattern=[${formattedPattern}], decision=${JSON.stringify(decision)})`;
}

export function formatNetworkRule(rule: NetworkRuleInput): string {
  return `network_rule(host=${JSON.stringify(rule.host.toLowerCase())}, protocol=${JSON.stringify(rule.protocol)}, decision=${JSON.stringify(rule.decision)})`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isErrCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

async function withPolicyLock<T>(
  policyPath: string,
  options: PolicyLockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = `${policyPath}.lock`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const deadline = Date.now() + timeoutMs;

  await fs.mkdir(path.dirname(policyPath), { recursive: true });

  let acquired = false;
  while (!acquired) {
    try {
      // O_CREAT | O_EXCL ensures mutual exclusion across concurrent appends and processes.
      const handle = await fs.open(lockPath, "wx");
      try {
        await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8");
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      if (!isErrCode(err, "EEXIST")) throw err;

      // Best-effort stale lock cleanup for crashed writers.
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > staleLockMs) {
          await fs.unlink(lockPath).catch((unlinkErr: unknown) => {
            if (!isErrCode(unlinkErr, "ENOENT")) throw unlinkErr;
          });
          continue;
        }
      } catch (statErr) {
        if (isErrCode(statErr, "ENOENT")) continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring policy lock: ${lockPath}`);
      }
      await sleep(10 + Math.floor(Math.random() * 20));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.unlink(lockPath).catch((unlinkErr: unknown) => {
      if (!isErrCode(unlinkErr, "ENOENT")) {
        // Swallow cleanup error after work already completed so we do not mask results.
      }
    });
  }
}

async function readExistingPolicy(policyPath: string): Promise<string> {
  try {
    return await fs.readFile(policyPath, "utf8");
  } catch (err) {
    if (isErrCode(err, "ENOENT")) return "";
    throw err;
  }
}

async function writeFileAtomically(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function appendLine(existing: string, line: string): string {
  if (existing.length === 0) return `${line}\n`;
  const separator = existing.endsWith("\n") ? "" : "\n";
  return `${existing}${separator}${line}\n`;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

/**
 * Appends an allow `prefix_rule` to `policyPath` under an advisory lock using
 * atomic temp-file replacement. Returns `false` if an identical rule exists.
 */
export async function appendAllowPrefixRule(
  policyPath: string,
  prefix: readonly string[],
  options: PolicyLockOptions = {},
): Promise<boolean> {
  if (prefix.length === 0 || prefix.some((tok) => tok.length === 0)) {
    throw new Error("Prefix rule pattern must be a non-empty array of non-empty strings");
  }

  return withPolicyLock(policyPath, options, async () => {
    const existing = await readExistingPolicy(policyPath);
    const parsed = parsePolicyFile(existing);
    const duplicate = parsed.rules.some(
      (rule) =>
        rule.kind === "prefix_rule" &&
        rule.decision === "allow" &&
        sameStringArray(rule.pattern, prefix),
    );
    if (duplicate) return false;

    const updated = appendLine(existing, formatPrefixRule(prefix, "allow"));
    await writeFileAtomically(policyPath, updated);
    return true;
  });
}

/**
 * Appends a `network_rule` to `policyPath` under an advisory lock using atomic
 * temp-file replacement. Returns `false` if an identical rule already exists.
 */
export async function appendNetworkRule(
  policyPath: string,
  rule: NetworkRuleInput,
  options: PolicyLockOptions = {},
): Promise<boolean> {
  const normalizedHost = validateHost(rule.host);
  if (!normalizedHost) {
    throw new Error(`Invalid network rule host: ${rule.host}`);
  }
  if (!VALID_PROTOCOLS.has(rule.protocol)) {
    throw new Error(`Invalid network rule protocol: ${rule.protocol}`);
  }
  if (!VALID_DECISIONS.has(rule.decision)) {
    throw new Error(`Invalid network rule decision: ${rule.decision}`);
  }

  return withPolicyLock(policyPath, options, async () => {
    const existing = await readExistingPolicy(policyPath);
    const parsed = parsePolicyFile(existing);
    const duplicate = parsed.rules.some(
      (item) =>
        item.kind === "network_rule" &&
        item.host.toLowerCase() === normalizedHost &&
        item.protocol === rule.protocol &&
        item.decision === rule.decision,
    );
    if (duplicate) return false;

    const updated = appendLine(
      existing,
      formatNetworkRule({ ...rule, host: normalizedHost }),
    );
    await writeFileAtomically(policyPath, updated);
    return true;
  });
}

import type { VirtualFsClient } from "@duya/harness-sdk";
import type { JsonValue } from "@duya/protocol";
import { sha256Hex, type TaskRecord } from "./protocol.js";

export interface VerificationResult {
  ok: boolean;
  failures: string[];
  evidence: Record<string, JsonValue>;
}

function resolveVerifyPath(rulePath: string, worktreePath?: string): string {
  if (!worktreePath) return rulePath;
  if (rulePath === "/workspace") return worktreePath;
  if (rulePath.startsWith("/workspace/")) {
    return `${worktreePath}/${rulePath.slice("/workspace/".length)}`;
  }
  return rulePath;
}

/**
 * Deterministic verification gate executed by the Coordinator before marking
 * any task as `done`. Never trusts a Worker's self-reported completion alone.
 */
export async function runVerificationGate(
  fs: Pick<VirtualFsClient, "stat" | "readText">,
  task: TaskRecord,
  modifiedPaths: readonly string[] = [],
): Promise<VerificationResult> {
  const failures: string[] = [];
  const evidence: Record<string, JsonValue> = {};

  for (let i = 0; i < task.verify_rules.length; i += 1) {
    const rule = task.verify_rules[i];
    if (rule.kind === "file_sha256") {
      if (!rule.path || !rule.expected_sha256) {
        failures.push(`rule[${i}] file_sha256 missing path or expected_sha256`);
        continue;
      }
      const targetPath = resolveVerifyPath(rule.path, task.worktree_path);
      const stat = await fs.stat(targetPath, false);
      if (!stat.exists) {
        failures.push(`file_sha256 failed: ${targetPath} does not exist`);
        evidence[`rule_${i}`] = { kind: "file_sha256", path: targetPath, exists: false };
        continue;
      }
      const content = (await fs.readText(targetPath)) ?? "";
      const actual = sha256Hex(content);
      evidence[`rule_${i}`] = {
        kind: "file_sha256",
        path: targetPath,
        expected: rule.expected_sha256,
        actual,
      };
      if (actual !== rule.expected_sha256) {
        failures.push(
          `file_sha256 mismatch for ${targetPath}: expected ${rule.expected_sha256}, got ${actual}`,
        );
      }
    } else if (rule.kind === "file_contains") {
      if (!rule.path || rule.expected_substring === undefined) {
        failures.push(`rule[${i}] file_contains missing path or expected_substring`);
        continue;
      }
      const targetPath = resolveVerifyPath(rule.path, task.worktree_path);
      const stat = await fs.stat(targetPath, false);
      if (!stat.exists) {
        failures.push(`file_contains failed: ${targetPath} does not exist`);
        evidence[`rule_${i}`] = { kind: "file_contains", path: targetPath, exists: false };
        continue;
      }
      const content = (await fs.readText(targetPath)) ?? "";
      const matched = content.includes(rule.expected_substring);
      evidence[`rule_${i}`] = {
        kind: "file_contains",
        path: targetPath,
        matched,
      };
      if (!matched) {
        failures.push(
          `file_contains failed for ${targetPath}: missing expected substring`,
        );
      }
    } else if (rule.kind === "path_allowlist") {
      const prefixes = rule.allowed_prefixes ?? [];
      const violations = modifiedPaths.filter(
        (p) => !prefixes.some((prefix) => p === prefix || p.startsWith(prefix)),
      );
      evidence[`rule_${i}`] = {
        kind: "path_allowlist",
        allowed_prefixes: prefixes,
        violations,
      };
      if (violations.length > 0) {
        failures.push(`path_allowlist violation: ${violations.join(", ")}`);
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    evidence,
  };
}

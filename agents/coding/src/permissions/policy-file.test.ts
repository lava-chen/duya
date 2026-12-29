import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendAllowPrefixRule,
  appendNetworkRule,
  evaluateNetworkRule,
  evaluatePrefixRule,
  parsePolicyFile,
} from "./policy-file.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "duya-policy-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("policy-file", () => {
  it("parses prefix_rule and network_rule entries including comments and multiline syntax", () => {
    const text = `
# Project policy
prefix_rule(pattern=["git", "status"], decision="allow") # inline comment
prefix_rule(
  pattern=['cargo', 'test',],
  decision='ask',
)
network_rule(host="API.Example.COM", protocol="https", decision="allow")
network_rule(host="internal.local", protocol="http", decision="deny")
`;
    const parsed = parsePolicyFile(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rules).toEqual([
      { kind: "prefix_rule", pattern: ["git", "status"], decision: "allow", line: 3 },
      { kind: "prefix_rule", pattern: ["cargo", "test"], decision: "ask", line: 4 },
      { kind: "network_rule", host: "api.example.com", protocol: "https", decision: "allow", line: 8 },
      { kind: "network_rule", host: "internal.local", protocol: "http", decision: "deny", line: 9 },
    ]);
  });

  it("handles quoting and escape sequences accurately", () => {
    const text = [
      `prefix_rule(pattern=["echo", "a\\"b\\\\c\\nd\\te\\u0021"], decision="allow")`,
      `prefix_rule(pattern=['echo', 'it\\'s ok'], decision='allow')`,
    ].join("\n");
    const parsed = parsePolicyFile(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rules).toEqual([
      { kind: "prefix_rule", pattern: ["echo", 'a"b\\c\nd\te!'], decision: "allow", line: 1 },
      { kind: "prefix_rule", pattern: ["echo", "it's ok"], decision: "allow", line: 2 },
    ]);
  });

  it("reports parse errors with accurate line numbers while continuing to parse valid lines", () => {
    const text = [
      `prefix_rule(pattern=["git", "status"], decision="allow")`,
      `unknown_rule(pattern=["ls"], decision="allow")`,
      `prefix_rule(pattern=[], decision="allow")`,
      `network_rule(host="bad host", protocol="https", decision="allow")`,
      `network_rule(host="ok.example.com", protocol="ftp", decision="allow")`,
      `prefix_rule(pattern=["git", "diff"], decision="allow", extra="nope")`,
      `prefix_rule(pattern=["unterminated`,
      `network_rule(host="valid.example.com", protocol="https", decision="ask")`,
    ].join("\n");

    const parsed = parsePolicyFile(text);
    expect(parsed.rules).toEqual([
      { kind: "prefix_rule", pattern: ["git", "status"], decision: "allow", line: 1 },
      { kind: "network_rule", host: "valid.example.com", protocol: "https", decision: "ask", line: 8 },
    ]);
    expect(parsed.errors.map((err) => err.line)).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it("evaluates prefix and network rules with deny > ask > allow precedence", () => {
    const parsed = parsePolicyFile(`
prefix_rule(pattern=["git"], decision="allow")
prefix_rule(pattern=["git", "push"], decision="ask")
prefix_rule(pattern=["git", "push", "--force"], decision="deny")
network_rule(host="api.example.com", protocol="https", decision="allow")
network_rule(host="api.example.com", protocol="https", decision="ask")
network_rule(host="api.example.com", protocol="https", decision="deny")
network_rule(host="docs.example.com", protocol="https", decision="allow")
network_rule(host="docs.example.com", protocol="https", decision="ask")
`);
    expect(parsed.errors).toEqual([]);

    expect(evaluatePrefixRule(parsed.rules, ["git", "status"])).toBe("allow");
    expect(evaluatePrefixRule(parsed.rules, ["git", "push", "origin", "main"])).toBe("ask");
    expect(evaluatePrefixRule(parsed.rules, ["git", "push", "--force", "origin"])).toBe("deny");
    expect(evaluatePrefixRule(parsed.rules, ["cargo", "test"])).toBeUndefined();
    expect(evaluatePrefixRule(parsed.rules, [])).toBeUndefined();

    expect(evaluateNetworkRule(parsed.rules, "API.EXAMPLE.COM", "https")).toBe("deny");
    expect(evaluateNetworkRule(parsed.rules, "docs.example.com", "https")).toBe("ask");
    expect(evaluateNetworkRule(parsed.rules, "docs.example.com", "http")).toBeUndefined();
  });

  it("safely handles concurrent appends under advisory lock without losing or duplicating rules", async () => {
    const dir = await makeTempDir();
    const policyPath = path.join(dir, "rules.policy");

    const prefixOps = Array.from({ length: 12 }, (_, idx) =>
      appendAllowPrefixRule(policyPath, ["git", `cmd-${idx}`]),
    );
    const networkOps = Array.from({ length: 6 }, (_, idx) =>
      appendNetworkRule(policyPath, {
        host: `svc-${idx}.example.com`,
        protocol: idx % 2 === 0 ? "https" : "http",
        decision: "allow",
      }),
    );
    // Include duplicate calls to verify lock-protected deduplication.
    const dupOps = [
      appendAllowPrefixRule(policyPath, ["git", "cmd-0"]),
      appendNetworkRule(policyPath, {
        host: "SVC-0.EXAMPLE.COM",
        protocol: "https",
        decision: "allow",
      }),
    ];

    await Promise.all([...prefixOps, ...networkOps, ...dupOps]);

    const content = await fs.readFile(policyPath, "utf8");
    const parsed = parsePolicyFile(content);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rules).toHaveLength(18);

    // Lock file should be cleaned up after completion.
    await expect(fs.access(`${policyPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recovers from a stale lock file left behind by a crashed writer", async () => {
    const dir = await makeTempDir();
    const policyPath = path.join(dir, "rules.policy");
    const lockPath = `${policyPath}.lock`;

    await fs.writeFile(lockPath, "99999\n0\n", "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    const added = await appendAllowPrefixRule(policyPath, ["git", "status"], {
      staleLockMs: 5_000,
      timeoutMs: 2_000,
    });
    expect(added).toBe(true);

    const parsed = parsePolicyFile(await fs.readFile(policyPath, "utf8"));
    expect(parsed.errors).toEqual([]);
    expect(parsed.rules).toHaveLength(1);
  });
});

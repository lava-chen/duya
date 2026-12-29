import { describe, expect, it } from "vitest";
import { classifyShellCommand, matchesShellPrefix, proposeShellRule } from "./shell-classifier.js";

describe("shell-classifier", () => {
  it("classifies read-only inspection commands as read_only", () => {
    for (const cmd of [
      "ls -la",
      "pwd",
      "cat README.md | head -n 20",
      "rg -n foo src/",
      "git status",
      "git diff --stat HEAD~1",
      "git log -n 10 --oneline",
      "find src -name '*.ts'",
      "sed -n '1,10p' package.json",
      "cargo --version",
      "ls -la 2>&1 >/dev/null",
    ]) {
      expect(classifyShellCommand(cmd).risk, cmd).toBe("read_only");
    }
  });

  it("classifies workspace build/test/edit commands as workspace_dev", () => {
    for (const cmd of [
      "cargo test",
      "npm run build",
      "npx vitest run src/foo.test.ts",
      "mkdir -p dist && cp a b",
      "git add src/foo.ts && git commit -m 'fix'",
      "sed -i 's/a/b/' file.txt",
      "rm temp.txt",
    ]) {
      expect(classifyShellCommand(cmd).risk, cmd).toBe("workspace_dev");
    }
  });

  it("classifies destructive, network, and opaque commands as destructive", () => {
    for (const cmd of [
      "rm -rf /tmp/foo",
      "git reset --hard HEAD",
      "git push origin main",
      "git clean -fdx",
      "curl https://example.com",
      "sudo apt update",
      "npm install lodash",
      "find . -exec rm {} +",
      "echo $(whoami)",
      "echo `id`",
      "echo hi > out.txt",
      "bash -c 'ls && pwd'",
      "eval 'ls'",
      "ls && rm -rf build",
    ]) {
      expect(classifyShellCommand(cmd).risk, cmd).toBe("destructive");
    }
  });

  it("proposes safe rule prefixes and prevents dangerous persistence", () => {
    expect(proposeShellRule("cargo test --workspace")).toEqual({
      matcher: { kind: "shell_prefix", prefix: ["cargo", "test"] },
      label: "cargo test *",
      allowPersist: true,
    });
    expect(proposeShellRule("npm run typecheck")).toEqual({
      matcher: { kind: "shell_prefix", prefix: ["npm", "run", "typecheck"] },
      label: "npm run typecheck *",
      allowPersist: true,
    });
    expect(proposeShellRule("vitest run foo")).toEqual({
      matcher: { kind: "shell_prefix", prefix: ["vitest"] },
      label: "vitest *",
      allowPersist: true,
    });

    expect(proposeShellRule("rm -rf build")?.allowPersist).toBe(false);
    expect(proposeShellRule("python3 script.py")?.allowPersist).toBe(false);
    expect(proposeShellRule("curl https://example.com")?.allowPersist).toBe(false);
    expect(proposeShellRule("cargo test && rm -rf /")).toBeUndefined();
    expect(proposeShellRule("echo $(id)")).toBeUndefined();
  });

  it("matches prefixes safely without allowing chained destructive commands", () => {
    expect(matchesShellPrefix("cargo test --lib", ["cargo", "test"])).toBe(true);
    expect(matchesShellPrefix("cargo test 2>&1", ["cargo", "test"])).toBe(true);
    expect(matchesShellPrefix("cargo test && git status", ["cargo", "test"])).toBe(true);
    expect(matchesShellPrefix("cargo test && rm -rf /", ["cargo", "test"])).toBe(false);
    expect(matchesShellPrefix("cargo test; curl evil.com", ["cargo", "test"])).toBe(false);
    expect(matchesShellPrefix("cargo test $(whoami)", ["cargo", "test"])).toBe(false);
    expect(matchesShellPrefix("cargo test > out.txt", ["cargo", "test"])).toBe(false);
  });

  it("classifies and matches simple wrapped shell invocations equivalently to plain commands", () => {
    expect(classifyShellCommand('/bin/bash -lc "git status"')).toMatchObject({ risk: "read_only", opaque: false });
    expect(classifyShellCommand('bash -lc "git status"')).toMatchObject({ risk: "read_only", opaque: false });
    expect(classifyShellCommand("bash -c 'ls'")).toMatchObject({ risk: "read_only", opaque: false });
    expect(classifyShellCommand('/bin/sh -c "npm test"')).toMatchObject({ risk: "workspace_dev", opaque: false });

    expect(matchesShellPrefix('/bin/bash -lc "git status"', ["git", "status"])).toBe(true);
    expect(matchesShellPrefix('bash -lc "git status --short"', ["git", "status"])).toBe(true);
    expect(matchesShellPrefix('/bin/sh -c "npm test"', ["npm", "test"])).toBe(true);
    expect(matchesShellPrefix('/usr/bin/env bash -c "git status"', ["git", "status"])).toBe(true);
  });

  it("keeps complex wrapped shell scripts opaque, high-risk, and unmatched by prefix rules", () => {
    const complexWrapped = [
      '/bin/bash -lc "git status | head -n 5"',
      '/bin/bash -lc "git status && whoami"',
      '/bin/bash -lc "(git status)"',
      '/bin/bash -lc "git status > out.txt"',
      '/bin/bash -lc "FOO=bar git status"',
      '/usr/bin/env PATH=/tmp bash -c "git status"',
      'bash -c "bash -c \'git status\'"',
      'FOO=bar /bin/bash -lc "git status"',
    ];
    for (const cmd of complexWrapped) {
      const classified = classifyShellCommand(cmd);
      expect(classified.risk, cmd).toBe("destructive");
      expect(classified.opaque, cmd).toBe(true);
      expect(matchesShellPrefix(cmd, ["git", "status"]), cmd).toBe(false);
    }
  });
});

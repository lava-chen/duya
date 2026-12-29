import { describe, expect, it } from "vitest";
import {
  CANONICAL_BASH_SCRIPT_PREFIX,
  CANONICAL_POWERSHELL_SCRIPT_PREFIX,
  canonicalizeCommandForApproval,
} from "./command-canonicalization.js";
import { canonicalizeCommandForApproval as reexportedCanonicalize } from "./shell-classifier.js";

describe("canonicalizeCommandForApproval", () => {
  it("is re-exported from shell-classifier", () => {
    expect(reexportedCanonicalize).toBe(canonicalizeCommandForApproval);
  });

  it("unwraps POSIX shell wrapper path differences for simple plain commands", () => {
    const variants: readonly (readonly string[])[] = [
      ["/bin/bash", "-lc", "git status"],
      ["bash", "-lc", "git status"],
      ["/bin/sh", "-c", "git status"],
      ["sh", "-c", "git status"],
      ["/usr/bin/env", "bash", "-c", "git status"],
      ["/usr/bin/env", "--", "bash", "-l", "-c", "git status"],
      ["/bin/zsh", "-lc", "  git   status  "],
    ];

    for (const argv of variants) {
      expect(canonicalizeCommandForApproval(argv), JSON.stringify(argv)).toEqual(["git", "status"]);
    }
  });

  it("tokenizes quoted arguments in simple plain commands", () => {
    expect(canonicalizeCommandForApproval(["/bin/bash", "-lc", `git commit -m "fix bug"`])).toEqual([
      "git",
      "commit",
      "-m",
      "fix bug",
    ]);
    expect(canonicalizeCommandForApproval(["bash", "-c", "rg 'foo bar' src/"])).toEqual([
      "rg",
      "foo bar",
      "src/",
    ]);
    expect(canonicalizeCommandForApproval(["bash", "-c", `echo "a\\"b" \\\\`])).toEqual([
      "echo",
      'a"b',
      "\\",
    ]);
  });

  it("preserves complex shell scripts with metacharacters under the bash sentinel prefix", () => {
    const complexScripts = [
      "git status; whoami",
      "cargo build && cargo test",
      "false || echo fallback",
      "ls | head -n 5",
      "echo hi > out.txt",
      "cat < in.txt",
      "echo $HOME",
      "echo $(id)",
      "echo `whoami`",
      "echo one\necho two",
      "echo hi &",
      "FOO=bar git status",
      "(git status)",
      "git status # trailing comment",
    ];

    for (const script of complexScripts) {
      expect(canonicalizeCommandForApproval(["/bin/bash", "-lc", script]), script).toEqual([
        CANONICAL_BASH_SCRIPT_PREFIX,
        "-lc",
        script,
      ]);
    }
  });

  it("preserves login vs non-login flags and normalizes separate -l -c", () => {
    expect(canonicalizeCommandForApproval(["/bin/sh", "-c", "ls && pwd"])).toEqual([
      CANONICAL_BASH_SCRIPT_PREFIX,
      "-c",
      "ls && pwd",
    ]);
    expect(canonicalizeCommandForApproval(["/bin/bash", "-l", "-c", "ls && pwd"])).toEqual([
      CANONICAL_BASH_SCRIPT_PREFIX,
      "-lc",
      "ls && pwd",
    ]);
  });

  it("keeps shell wrapper intact when positional arguments or env mutations are present", () => {
    expect(canonicalizeCommandForApproval(["bash", "-c", "echo hi", "_", "arg1"])).toEqual([
      "bash",
      "-c",
      "echo hi",
      "_",
      "arg1",
    ]);
    expect(canonicalizeCommandForApproval(["/usr/bin/env", "PATH=/tmp", "bash", "-c", "git status"])).toEqual([
      "/usr/bin/env",
      "PATH=/tmp",
      "bash",
      "-c",
      "git status",
    ]);
  });

  it("canonicalizes PowerShell wrappers under the PowerShell sentinel prefix", () => {
    expect(canonicalizeCommandForApproval(["powershell", "-Command", "Get-Date"])).toEqual([
      CANONICAL_POWERSHELL_SCRIPT_PREFIX,
      "Get-Date",
    ]);
    expect(
      canonicalizeCommandForApproval(["C:\\Windows\\System32\\powershell.exe", "-NoProfile", "-c", "Get-ChildItem"]),
    ).toEqual([CANONICAL_POWERSHELL_SCRIPT_PREFIX, "Get-ChildItem"]);
    expect(canonicalizeCommandForApproval(["pwsh", "-NonInteractive", "-Command", "Write-Host", "hi"])).toEqual([
      CANONICAL_POWERSHELL_SCRIPT_PREFIX,
      "Write-Host hi",
    ]);
  });

  it("returns a shallow copy for non-wrapped commands and empty argv", () => {
    const input = ["cargo", "test", "--workspace"];
    const result = canonicalizeCommandForApproval(input);
    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    expect(canonicalizeCommandForApproval([])).toEqual([]);
  });
});

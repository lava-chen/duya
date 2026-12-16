import { createPermissionRule } from "@duya/agent-coding/permissions";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { desktopCodingPermissions } from "./coding-permissions.js";

describe("desktopCodingPermissions", () => {
  let dir = "";
  let wsA = "";
  let wsB = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "duya-coding-perm-"));
    wsA = mkdtempSync(join(tmpdir(), "duya-ws-a-"));
    wsB = mkdtempSync(join(tmpdir(), "duya-ws-b-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  });

  it("defaults to auto, persists default mode and workspace/global rules with 0600 permissions", () => {
    const handle = desktopCodingPermissions(() => dir);
    expect(handle("coding-permissions-load", { workspace: wsA })).toEqual({
      defaultMode: "auto",
      rules: [],
    });

    handle("coding-permissions-set-default-mode", { mode: "ask" });
    const ruleWs = createPermissionRule("allow", { kind: "shell_prefix", prefix: ["cargo", "test"] }, "workspace", "cargo test *");
    const ruleGlobal = createPermissionRule("allow", { kind: "mcp_tool", server: "github", tool: "create_issue" }, "global", "github / create_issue");
    handle("coding-permissions-add-rule", { workspace: wsA, rule: ruleWs });
    handle("coding-permissions-add-rule", { rule: ruleGlobal });

    const loadedA = handle("coding-permissions-load", { workspace: wsA }) as { defaultMode: string; rules: unknown[] };
    const loadedB = handle("coding-permissions-load", { workspace: wsB }) as { defaultMode: string; rules: unknown[] };
    expect(loadedA.defaultMode).toBe("ask");
    expect(loadedA.rules).toHaveLength(2);
    expect(loadedB.rules).toHaveLength(1);

    const fileMode = statSync(join(dir, "coding-permissions.json")).mode & 0o777;
    expect(fileMode).toBe(0o600);

    handle("coding-permissions-remove-rule", { id: ruleWs.id, scope: "workspace", workspace: wsA });
    expect((handle("coding-permissions-load", { workspace: wsA }) as { rules: unknown[] }).rules).toHaveLength(1);
  });

  it("rejects overly broad or dangerous shell prefixes from permanent persistence", () => {
    const handle = desktopCodingPermissions(() => dir);
    const badRule = createPermissionRule("allow", { kind: "shell_prefix", prefix: ["rm"] }, "global", "rm *");
    expect(() => handle("coding-permissions-add-rule", { rule: badRule })).toThrow(/broad or risky/);
  });
});

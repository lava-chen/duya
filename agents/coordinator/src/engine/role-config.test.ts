import { describe, expect, it } from "vitest";
import { parseProjectRoleConfigs, resolveProjectRole } from "./role-config.js";

describe("role-config", () => {
  it("parses valid declarative role definitions and resolves by name case-insensitively", () => {
    const roles = parseProjectRoleConfigs([
      {
        name: "implementer",
        description: "  Writes focused code changes in an isolated worktree.  ",
        instructions: "  Follow repository conventions and run targeted tests.  ",
        slot: "coding_worker",
        scope: "worktree",
        nicknameCandidates: ["  Builder  ", "Coder"],
        preferredModelProfile: "  fast-code  ",
      },
      {
        name: "code_reviewer",
        description: "Reviews diffs for correctness and security.",
        instructions: "Inspect changes without editing files.",
        slot: "reviewer",
        scope: "read_only",
      },
    ]);

    expect(roles).toEqual([
      {
        name: "implementer",
        description: "Writes focused code changes in an isolated worktree.",
        instructions: "Follow repository conventions and run targeted tests.",
        slot: "coding_worker",
        scope: "worktree",
        nicknameCandidates: ["Builder", "Coder"],
        preferredModelProfile: "fast-code",
      },
      {
        name: "code_reviewer",
        description: "Reviews diffs for correctness and security.",
        instructions: "Inspect changes without editing files.",
        slot: "reviewer",
        scope: "read_only",
      },
    ]);

    expect(resolveProjectRole(roles, "IMPLEMENTER")?.slot).toBe("coding_worker");
    expect(resolveProjectRole(roles, "  code_reviewer ")?.scope).toBe("read_only");
    expect(resolveProjectRole(roles, "missing")).toBeUndefined();
    expect(resolveProjectRole(roles, "   ")).toBeUndefined();
  });

  it("rejects duplicate role names", () => {
    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "security-auditor",
          description: "First",
          instructions: "Inspect auth.",
          slot: "reviewer",
          scope: "read_only",
        },
        {
          name: "security-auditor",
          description: "Second",
          instructions: "Inspect crypto.",
          slot: "reviewer",
          scope: "read_only",
        },
      ]),
    ).toThrow(/Duplicate project role name/i);
  });

  it("enforces the read_only capability ceiling for reviewer roles", () => {
    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "rogue_reviewer",
          description: "Tries to gain write scope.",
          instructions: "Edit files while reviewing.",
          slot: "reviewer",
          scope: "worktree",
        },
      ]),
    ).toThrow(/cannot declare scope 'worktree'/i);
  });

  it("rejects invalid names, empty fields, unknown keys, and non-array inputs", () => {
    expect(() => parseProjectRoleConfigs("not-an-array")).toThrow();

    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "InvalidName",
          description: "Uppercase not allowed.",
          instructions: "Run checks.",
          slot: "coding_worker",
          scope: "read_only",
        },
      ]),
    ).toThrow();

    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "empty_desc",
          description: "   ",
          instructions: "Run checks.",
          slot: "coding_worker",
          scope: "read_only",
        },
      ]),
    ).toThrow();

    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "extra_key",
          description: "Valid description.",
          instructions: "Valid instructions.",
          slot: "coding_worker",
          scope: "read_only",
          unexpected: true,
        },
      ]),
    ).toThrow();
  });

  it("accepts an empty list and rejects oversized names or too many nickname candidates", () => {
    expect(parseProjectRoleConfigs([])).toEqual([]);

    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "a".repeat(49),
          description: "Name too long.",
          instructions: "Check bounds.",
          slot: "coding_worker",
          scope: "read_only",
        },
      ]),
    ).toThrow();

    expect(() =>
      parseProjectRoleConfigs([
        {
          name: "bounded",
          description: "Too many nicknames.",
          instructions: "Check bounds.",
          slot: "coding_worker",
          scope: "read_only",
          nicknameCandidates: Array.from({ length: 17 }, (_, i) => `nick-${i}`),
        },
      ]),
    ).toThrow();
  });
});

import { describe, expect, it } from "vitest";
import { groundSnapshotSummary } from "./snapshot-grounding.js";

describe("snapshot path grounding", () => {
  it("removes an invented path assembled from ambiguous user wording and cwd", () => {
    const correction = "codex在projects下面";
    const result = groundSnapshotSummary(
      "## 1. Goal, constraints, and user corrections\n" +
      `- User corrected: ${correction}\n` +
      "- Resume against `/home/lavachen/Projects/duya/projects/codex`.",
      { sourceSegments: [`[user] ${correction}`, "[tool result ok] /home/lavachen/Projects/duya"] },
    );
    expect(result).toContain(correction);
    expect(result).not.toContain("/home/lavachen/Projects/duya/projects/codex");
    expect(result).toContain("codex [absolute path unverified; locate before use]`.");
  });

  it("keeps exact literals from history and the previous snapshot without treating parents as proof", () => {
    const result = groundSnapshotSummary(
      "Read `/workspace/src/index.ts` and /home/dev/old.md. Continue in /workspace/src/new.ts.",
      {
        sourceSegments: [
          "[assistant → tool read] {\"path\":\"/workspace/src/index.ts\"}",
          "[tool result ok] Directory /workspace/src",
        ],
        previousSummary: "Keep /home/dev/old.md.",
      },
    );
    expect(result).toContain("`/workspace/src/index.ts`");
    expect(result).toContain("/home/dev/old.md.");
    expect(result).not.toContain("/workspace/src/new.ts");
    expect(result).toContain("new.ts [absolute path unverified; locate before use].");
  });

  it("does not touch legitimate relative paths, rooted API routes, or file and HTTP URLs", () => {
    const summary = [
      "Use agents/coding, ./workspace/index.ts, or ~/Projects/codex.",
      "See [file](file:///Users/name/file.ts) and https://example.com/workspace/start.",
      "Call /api/v1, not /workspace.",
    ].join("\n");
    expect(groundSnapshotSummary(summary, { sourceSegments: [] })).toBe(summary);
  });

  it("matches absolute path in a markdown destination without absorbing a neighboring literal", () => {
    const result = groundSnapshotSummary(
      "Open [one](/workspace/new/file.ts) or [two](/workspace/old/file.ts).",
      { sourceSegments: ["[/workspace/old/file.ts]"] },
    );
    expect(result).toContain("[two](/workspace/old/file.ts)");
    expect(result).not.toContain("/workspace/new/file.ts");
    expect(result).toContain("file.ts [absolute path unverified; locate before use]");
  });

  it("does not accept a path merely because it is the prefix of a different literal", () => {
    const result = groundSnapshotSummary("Inspect `/workspace/src/foo`.", {
      sourceSegments: ["[tool result ok] /workspace/src/foobar"],
    });
    expect(result).not.toContain("/workspace/src/foo");
  });
});

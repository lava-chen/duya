import { describe, expect, it } from "vitest";
import { createSubagentExtension } from "./engine/tools/agents.js";
import { buildCodingGrants, codingAllowedHarnesses } from "./permissions.js";

describe("coding spawn harness allow list", () => {
  it("keeps the built-in template when an external contract binding is added", () => {
    expect(codingAllowedHarnesses(["alt-worker"])).toEqual(["duya-coding", "alt-worker"]);
    expect(codingAllowedHarnesses([" duya-coding ", "alt-worker", "alt-worker"])).toEqual([
      "duya-coding",
      "alt-worker",
    ]);
    const grant = buildCodingGrants("ask", { extraHarnesses: ["alt-worker"] })
      .find((rule) => rule.resource_pattern === "/actors" && rule.actions.includes("spawn"));
    expect(grant?.constraints.allowed_harnesses).toEqual(["duya-coding", "alt-worker"]);
  });

  it("advertises an external template without changing the role default", () => {
    const extension = createSubagentExtension({ additionalHarnessTemplates: ["alt-worker", "duya-coding"] });
    const properties = extension.tools?.[0]?.definition.inputSchema.properties;
    const description = properties && typeof properties === "object"
      ? (properties as { harnessTemplate?: { description?: string } }).harnessTemplate?.description
      : undefined;
    expect(description).toContain('default "duya-coding"');
    expect(description).toContain("alt-worker");
    expect(description).toContain("keep the default template");
  });
});

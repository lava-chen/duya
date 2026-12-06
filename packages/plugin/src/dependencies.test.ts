import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "./manifest.js";
import { assertPluginDependencies, resolvePluginDependencies } from "./dependencies.js";

function makeAgentPlugin(
  id: string,
  harnessName: string,
  extras: Record<string, unknown> = {},
) {
  return parsePluginManifest({
    schemaVersion: 1,
    id,
    version: "0.1.0",
    name: id,
    agent: {
      name: harnessName,
      harnessName,
      version: "0.1.0",
      entrypoint: { program: "node", args: ["./dist/cli.js"] },
      protocol: { id: `${harnessName}/v1` },
    },
    ...extras,
  });
}

describe("Mod-style plugin dependency resolver", () => {
  it("topologically orders plugins and derives allowed_harnesses from loaded dependencies", () => {
    const coding = makeAgentPlugin("builtin:duya-coding", "duya-coding");
    const coordinator = makeAgentPlugin("builtin:duya-coordinator", "duya-coordinator", {
      optionalDependencies: [
        { pluginId: "builtin:duya-coding", harnesses: ["duya-coding"] },
      ],
    });

    const res = assertPluginDependencies([coordinator, coding]);
    expect(res.ok).toBe(true);
    expect(res.order).toEqual(["builtin:duya-coding", "builtin:duya-coordinator"]);
    expect(res.allowedHarnessesByPlugin["builtin:duya-coordinator"]).toEqual(["duya-coding"]);
    expect(res.missingOptional).toEqual([]);
  });

  it("gracefully degrades when an optional dependency is not installed", () => {
    const coordinator = makeAgentPlugin("builtin:duya-coordinator", "duya-coordinator", {
      optionalDependencies: [
        { pluginId: "builtin:duya-coding", harnesses: ["duya-coding"], reason: "Coding delegation" },
      ],
    });

    const res = assertPluginDependencies([coordinator]);
    expect(res.ok).toBe(true);
    expect(res.order).toEqual(["builtin:duya-coordinator"]);
    expect(res.allowedHarnessesByPlugin["builtin:duya-coordinator"]).toEqual([]);
    expect(res.missingOptional).toEqual([
      {
        pluginId: "builtin:duya-coordinator",
        targetPluginId: "builtin:duya-coding",
        harnesses: ["duya-coding"],
        reason: "Coding delegation",
      },
    ]);
  });

  it("reports a clear error when a hard dependency is missing", () => {
    const pluginA = makeAgentPlugin("plugin:a", "a", {
      dependencies: [{ pluginId: "plugin:missing", harnesses: ["m"] }],
    });

    const res = resolvePluginDependencies([pluginA]);
    expect(res.ok).toBe(false);
    expect(res.errors[0].code).toBe("MISSING_DEPENDENCY");
    expect(() => assertPluginDependencies([pluginA])).toThrow(/missing plugin "plugin:missing"/);
  });

  it("detects circular dependencies across plugins", () => {
    const a = makeAgentPlugin("plugin:a", "a", {
      dependencies: [{ pluginId: "plugin:b" }],
    });
    const b = makeAgentPlugin("plugin:b", "b", {
      dependencies: [{ pluginId: "plugin:a" }],
    });

    const res = resolvePluginDependencies([a, b]);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === "DEPENDENCY_CYCLE")).toBe(true);
    expect(() => assertPluginDependencies([a, b])).toThrow(/Circular plugin dependency/);
  });
});

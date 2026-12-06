import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "@duya/plugin";
import {
  orderHarnessesByPluginDependencies,
  type HarnessCommandRegistration,
} from "./bootstrap.js";

function reg(name: string, pluginId?: string): HarnessCommandRegistration {
  return {
    name,
    ...(pluginId ? { pluginId } : {}),
    spec: { type: "command", program: "node", args: [`${name}.js`], cwd: null, env: {} },
  };
}

describe("orderHarnessesByPluginDependencies", () => {
  it("orders harnesses topologically (duya-coding before duya-coordinator) and derives allowedHarnessesByPlugin", () => {
    const codingManifest = parsePluginManifest({
      schemaVersion: 1,
      id: "builtin:duya-coding",
      version: "0.1.0",
      agent: {
        name: "coding",
        harnessName: "duya-coding",
        version: "0.1.0",
        entrypoint: { program: "node", args: ["./dist/engine/cli.js"] },
        protocol: { id: "duya.coding/v1" },
      },
    });
    const coordinatorManifest = parsePluginManifest({
      schemaVersion: 1,
      id: "builtin:duya-coordinator",
      version: "0.1.0",
      optionalDependencies: [
        { pluginId: "builtin:duya-coding", harnesses: ["duya-coding"] },
      ],
      agent: {
        name: "coordinator",
        harnessName: "duya-coordinator",
        version: "0.1.0",
        entrypoint: { program: "node", args: ["./dist/engine/coordinator-cli.js"] },
        protocol: { id: "duya.coordinator/v1" },
      },
    });

    // Pass coordinator BEFORE coding to verify topological reordering
    const result = orderHarnessesByPluginDependencies(
      [
        reg("duya-coordinator-worker"),
        reg("duya-coordinator", "builtin:duya-coordinator"),
        reg("duya-coding", "builtin:duya-coding"),
      ],
      [coordinatorManifest, codingManifest],
    );

    expect(result.orderedHarnesses.map((h) => h.name)).toEqual([
      "duya-coding",
      "duya-coordinator",
      "duya-coordinator-worker",
    ]);
    expect(result.allowedHarnessesByPlugin["builtin:duya-coordinator"]).toEqual([
      "duya-coding",
    ]);
  });

  it("throws when a hard plugin dependency is missing", () => {
    const broken = parsePluginManifest({
      schemaVersion: 1,
      id: "plugin:broken",
      version: "0.1.0",
      dependencies: [{ pluginId: "plugin:missing", harnesses: ["missing"] }],
    });
    expect(() =>
      orderHarnessesByPluginDependencies([reg("broken", "plugin:broken")], [broken]),
    ).toThrow(/missing plugin "plugin:missing"/);
  });
});

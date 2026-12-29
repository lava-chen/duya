import { describe, expect, it } from "vitest";
import { createAssemblyDriftTracker, fingerprintAssembly } from "./assembly-fingerprint.js";

const HEX_16_RE = /^[0-9a-f]{16}$/;

describe("fingerprintAssembly", () => {
  it("returns 16-char lowercase hex SHA-256 digests", () => {
    const fp = fingerprintAssembly({
      system: "You are a helpful coding assistant.",
      tools: [{ name: "read", description: "Read file", inputSchema: { type: "object" } }],
    });
    expect(fp.systemPrompt).toMatch(HEX_16_RE);
    expect(fp.tools).toMatch(HEX_16_RE);
  });

  it("preserves exact whitespace in system prompts", () => {
    const base = fingerprintAssembly({ system: "line one\nline two" });
    const trailingSpace = fingerprintAssembly({ system: "line one\nline two " });
    const extraNewline = fingerprintAssembly({ system: [{ text: "line one" }, { text: "line two" }] });
    expect(base.systemPrompt).not.toBe(trailingSpace.systemPrompt);
    expect(base.systemPrompt).not.toBe(extraNewline.systemPrompt);

    const matchingParts = fingerprintAssembly({ system: "line one\n\nline two" });
    expect(extraNewline.systemPrompt).toBe(matchingParts.systemPrompt);
  });

  it("canonicalizes object key order while preserving tool and schema array order", () => {
    const a = fingerprintAssembly({
      tools: [
        {
          name: "edit",
          description: "Edit file",
          inputSchema: {
            type: "object",
            properties: {
              b: { type: "string", enum: ["x", "y"] },
              a: { type: "number" },
            },
            required: ["a", "b"],
          },
        },
        { name: "read", description: "Read file", inputSchema: { type: "object" } },
      ],
    });
    const reorderedKeys = fingerprintAssembly({
      tools: [
        {
          inputSchema: {
            required: ["a", "b"],
            properties: {
              a: { type: "number", ignored: undefined },
              b: { enum: ["x", "y"], type: "string" },
            },
            type: "object",
          },
          description: "Edit file",
          name: "edit",
        },
        { name: "read", description: "Read file", inputSchema: { type: "object" } },
      ],
    });
    expect(reorderedKeys.tools).toBe(a.tools);

    const reorderedTools = fingerprintAssembly({
      tools: [
        { name: "read", description: "Read file", inputSchema: { type: "object" } },
        {
          name: "edit",
          description: "Edit file",
          inputSchema: {
            type: "object",
            properties: {
              b: { type: "string", enum: ["x", "y"] },
              a: { type: "number" },
            },
            required: ["a", "b"],
          },
        },
      ],
    });
    expect(reorderedTools.tools).not.toBe(a.tools);

    const reorderedEnum = fingerprintAssembly({
      tools: [
        {
          name: "edit",
          description: "Edit file",
          inputSchema: {
            type: "object",
            properties: {
              b: { type: "string", enum: ["y", "x"] },
              a: { type: "number" },
            },
            required: ["a", "b"],
          },
        },
        { name: "read", description: "Read file", inputSchema: { type: "object" } },
      ],
    });
    expect(reorderedEnum.tools).not.toBe(a.tools);
  });

  it("treats undefined and empty tools identically", () => {
    expect(fingerprintAssembly({}).tools).toBe(fingerprintAssembly({ tools: [] }).tools);
  });

  it("throws TypeError on cyclic tool schemas while allowing shared non-cyclic references", () => {
    const shared = { type: "string" };
    const dag = fingerprintAssembly({
      tools: [
        {
          name: "search",
          description: "Search",
          inputSchema: { properties: { a: shared, b: shared } },
        },
      ],
    });
    expect(dag.tools).toMatch(HEX_16_RE);

    const cyclic: Record<string, unknown> = { type: "object" };
    cyclic.self = cyclic;
    expect(() =>
      fingerprintAssembly({
        tools: [{ name: "bad", description: "Cyclic", inputSchema: cyclic }],
      }),
    ).toThrow(TypeError);
  });
});

describe("createAssemblyDriftTracker", () => {
  it("tracks drift independently per key and supports targeted and full reset", () => {
    const tracker = createAssemblyDriftTracker();
    const base = {
      system: "sys-1",
      tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
    };

    const first = tracker.check("session-a", base);
    expect(first.drifted).toBe(false);
    expect(first.systemChanged).toBe(false);
    expect(first.toolsChanged).toBe(false);
    expect(first.previous).toBeUndefined();

    const same = tracker.check("session-a", base);
    expect(same.drifted).toBe(false);
    expect(same.previous).toEqual(first.current);

    const systemDrift = tracker.check("session-a", { ...base, system: "sys-2" });
    expect(systemDrift).toMatchObject({ drifted: true, systemChanged: true, toolsChanged: false });

    const toolsDrift = tracker.check("session-a", {
      system: "sys-2",
      tools: [{ name: "write", description: "Write", inputSchema: { type: "object" } }],
    });
    expect(toolsDrift).toMatchObject({ drifted: true, systemChanged: false, toolsChanged: true });

    const otherKey = tracker.check("session-b", base);
    expect(otherKey.drifted).toBe(false);
    expect(otherKey.previous).toBeUndefined();

    tracker.reset("session-a");
    expect(tracker.check("session-a", base).previous).toBeUndefined();
    expect(tracker.check("session-b", base).previous).toBeDefined();

    tracker.reset();
    expect(tracker.check("session-b", base).previous).toBeUndefined();
  });

  it("does not corrupt prior tracked state when fingerprinting throws", () => {
    const tracker = createAssemblyDriftTracker();
    const valid = { system: "stable", tools: [] };
    const first = tracker.check("k", valid);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() =>
      tracker.check("k", { system: "stable", tools: [{ name: "c", description: "", inputSchema: cyclic }] }),
    ).toThrow(TypeError);

    const after = tracker.check("k", valid);
    expect(after.drifted).toBe(false);
    expect(after.previous).toEqual(first.current);
  });
});

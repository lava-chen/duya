import assert from "node:assert/strict";
import test from "node:test";
import { checkSchemaCompatibility } from "./check-protocol-compat.mjs";

test("allows strictly additive schema changes", () => {
  const baseline = {
    type: "object",
    definitions: {
      Status: { type: "string", enum: ["open", "closed"] },
      Item: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
          label: { type: "string" },
        },
      },
    },
  };
  const candidate = {
    type: "object",
    definitions: {
      Status: { type: "string", enum: ["open", "closed", "pending"] },
      Item: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
          label: { type: ["string", "null"] },
          note: { type: "string" },
        },
      },
      ExtraDef: { type: "integer" },
    },
  };

  const result = checkSchemaCompatibility(baseline, candidate);
  assert.equal(result.ok, true);
  assert.deepEqual(result.breaking, []);
});

test("detects removed-def", () => {
  const res = checkSchemaCompatibility(
    { $defs: { Alpha: { type: "string" }, Beta: { type: "number" } } },
    { $defs: { Alpha: { type: "string" } } },
  );
  assert.equal(res.ok, false);
  assert.ok(res.breaking.some((b) => b.rule === "removed-def" && b.path === "$defs.Beta"));
});

test("detects removed-property including nested properties", () => {
  const res = checkSchemaCompatibility(
    {
      definitions: {
        Outer: {
          type: "object",
          properties: {
            nested: {
              type: "object",
              properties: { a: { type: "string" }, b: { type: "number" } },
            },
          },
        },
      },
    },
    {
      definitions: {
        Outer: {
          type: "object",
          properties: {
            nested: {
              type: "object",
              properties: { a: { type: "string" } },
            },
          },
        },
      },
    },
  );
  assert.equal(res.ok, false);
  assert.ok(
    res.breaking.some(
      (b) => b.rule === "removed-property" && b.path === "definitions.Outer.properties.nested.properties.b",
    ),
  );
});

test("detects new-required-property", () => {
  const res = checkSchemaCompatibility(
    {
      definitions: {
        Req: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" }, extra: { type: "string" } },
        },
      },
    },
    {
      definitions: {
        Req: {
          type: "object",
          required: ["id", "extra"],
          properties: { id: { type: "string" }, extra: { type: "string" } },
        },
      },
    },
  );
  assert.equal(res.ok, false);
  assert.ok(res.breaking.some((b) => b.rule === "new-required-property" && b.path === "definitions.Req"));
});

test("detects removed-enum-value", () => {
  const res = checkSchemaCompatibility(
    { definitions: { Mode: { type: "string", enum: ["fast", "full"] } } },
    { definitions: { Mode: { type: "string", enum: ["full"] } } },
  );
  assert.equal(res.ok, false);
  assert.ok(res.breaking.some((b) => b.rule === "removed-enum-value" && b.path === "definitions.Mode"));
});

test("detects changed-const", () => {
  const res = checkSchemaCompatibility(
    { definitions: { Frame: { type: "object", properties: { kind: { const: "v1" } } } } },
    { definitions: { Frame: { type: "object", properties: { kind: { const: "v2" } } } } },
  );
  assert.equal(res.ok, false);
  assert.ok(
    res.breaking.some((b) => b.rule === "changed-const" && b.path === "definitions.Frame.properties.kind"),
  );
});

test("detects incompatible-type-change for type narrowing and $ref change", () => {
  const narrowed = checkSchemaCompatibility(
    {
      definitions: {
        Val: { type: ["string", "null"] },
        RefHolder: { $ref: "#/definitions/A" },
      },
    },
    {
      definitions: {
        Val: { type: "string" },
        RefHolder: { $ref: "#/definitions/B" },
      },
    },
  );
  assert.equal(narrowed.ok, false);
  assert.ok(
    narrowed.breaking.some((b) => b.rule === "incompatible-type-change" && b.path === "definitions.Val"),
  );
  assert.ok(
    narrowed.breaking.some((b) => b.rule === "incompatible-type-change" && b.path === "definitions.RefHolder"),
  );
});

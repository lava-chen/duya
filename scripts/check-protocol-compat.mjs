#!/usr/bin/env node
/**
 * Backward-compatibility gate for Duya Kernel JSON Schema (`kernel/protocol/v1/schema.json`).
 * Flags breaking changes against a committed baseline while allowing strictly additive evolution.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BASELINE = path.join(REPO_ROOT, "kernel/protocol/v1/schema.baseline.json");
const DEFAULT_CANDIDATE = path.join(REPO_ROOT, "kernel/protocol/v1/schema.json");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function getDefs(schema) {
  const defs = {};
  if (isPlainObject(schema?.definitions)) {
    Object.assign(defs, schema.definitions);
  }
  if (isPlainObject(schema?.$defs)) {
    Object.assign(defs, schema.$defs);
  }
  return defs;
}

function toTypeSet(typeValue) {
  if (typeof typeValue === "string") return new Set([typeValue]);
  if (Array.isArray(typeValue)) {
    return new Set(typeValue.filter((entry) => typeof entry === "string"));
  }
  return null;
}

function compareNode(baseNode, candNode, nodePath, breaking) {
  if (!isPlainObject(baseNode) || !isPlainObject(candNode)) {
    return;
  }

  if (typeof baseNode.$ref === "string" && candNode.$ref !== baseNode.$ref) {
    breaking.push({
      rule: "incompatible-type-change",
      path: nodePath,
      message: `$ref changed from ${JSON.stringify(baseNode.$ref)} to ${JSON.stringify(candNode.$ref ?? null)}`,
    });
  }

  const baseTypes = toTypeSet(baseNode.type);
  const candTypes = toTypeSet(candNode.type);
  if (baseTypes && candTypes) {
    for (const t of baseTypes) {
      if (!candTypes.has(t)) {
        breaking.push({
          rule: "incompatible-type-change",
          path: nodePath,
          message: `allowed type ${JSON.stringify(t)} was removed (now ${JSON.stringify([...candTypes])})`,
        });
      }
    }
  }

  if (Object.hasOwn(baseNode, "const")) {
    if (!Object.hasOwn(candNode, "const") || stableStringify(baseNode.const) !== stableStringify(candNode.const)) {
      breaking.push({
        rule: "changed-const",
        path: nodePath,
        message: `const changed from ${stableStringify(baseNode.const)} to ${Object.hasOwn(candNode, "const") ? stableStringify(candNode.const) : "<removed>"}`,
      });
    }
  }

  if (Array.isArray(baseNode.enum)) {
    if (Array.isArray(candNode.enum)) {
      const candEnumKeys = new Set(candNode.enum.map(stableStringify));
      for (const value of baseNode.enum) {
        if (!candEnumKeys.has(stableStringify(value))) {
          breaking.push({
            rule: "removed-enum-value",
            path: nodePath,
            message: `enum value ${stableStringify(value)} was removed`,
          });
        }
      }
    } else if (Object.hasOwn(candNode, "const")) {
      const constKey = stableStringify(candNode.const);
      for (const value of baseNode.enum) {
        if (stableStringify(value) !== constKey) {
          breaking.push({
            rule: "removed-enum-value",
            path: nodePath,
            message: `enum value ${stableStringify(value)} was removed when narrowed to const ${constKey}`,
          });
        }
      }
    }
  }

  const baseRequired = new Set(Array.isArray(baseNode.required) ? baseNode.required : []);
  if (Array.isArray(candNode.required)) {
    for (const prop of candNode.required) {
      if (!baseRequired.has(prop)) {
        breaking.push({
          rule: "new-required-property",
          path: nodePath,
          message: `property ${JSON.stringify(prop)} became required`,
        });
      }
    }
  }

  if (isPlainObject(baseNode.properties)) {
    const candProps = isPlainObject(candNode.properties) ? candNode.properties : {};
    for (const [prop, basePropSchema] of Object.entries(baseNode.properties)) {
      if (!Object.hasOwn(candProps, prop)) {
        breaking.push({
          rule: "removed-property",
          path: `${nodePath}.properties.${prop}`,
          message: `property ${JSON.stringify(prop)} was removed`,
        });
      } else {
        compareNode(basePropSchema, candProps[prop], `${nodePath}.properties.${prop}`, breaking);
      }
    }
  }

  if (isPlainObject(baseNode.items) && isPlainObject(candNode.items)) {
    compareNode(baseNode.items, candNode.items, `${nodePath}.items`, breaking);
  }

  if (isPlainObject(baseNode.additionalProperties) && isPlainObject(candNode.additionalProperties)) {
    compareNode(
      baseNode.additionalProperties,
      candNode.additionalProperties,
      `${nodePath}.additionalProperties`,
      breaking,
    );
  }
}

export function checkSchemaCompatibility(baseline, candidate) {
  const breaking = [];

  const baseDefs = getDefs(baseline);
  const candDefs = getDefs(candidate);
  const defKey = isPlainObject(baseline?.$defs) ? "$defs" : "definitions";

  for (const [name, baseDef] of Object.entries(baseDefs)) {
    if (!Object.hasOwn(candDefs, name)) {
      breaking.push({
        rule: "removed-def",
        path: `${defKey}.${name}`,
        message: `definition ${JSON.stringify(name)} was removed`,
      });
    } else {
      compareNode(baseDef, candDefs[name], `${defKey}.${name}`, breaking);
    }
  }

  compareNode(baseline, candidate, "$", breaking);

  return {
    ok: breaking.length === 0,
    breaking,
  };
}

function parseCliArgs(argv) {
  const opts = {
    baseline: DEFAULT_BASELINE,
    candidate: DEFAULT_CANDIDATE,
    updateBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--baseline") opts.baseline = path.resolve(argv[++i]);
    else if (arg === "--candidate") opts.candidate = path.resolve(argv[++i]);
    else if (arg === "--update-baseline") opts.updateBaseline = true;
    else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.updateBaseline) {
    fs.mkdirSync(path.dirname(opts.baseline), { recursive: true });
    fs.copyFileSync(opts.candidate, opts.baseline);
    console.log(`Updated protocol schema baseline: ${opts.baseline}`);
    return;
  }

  const baseline = JSON.parse(fs.readFileSync(opts.baseline, "utf8"));
  const candidate = JSON.parse(fs.readFileSync(opts.candidate, "utf8"));
  const result = checkSchemaCompatibility(baseline, candidate);

  if (result.ok) {
    console.log("Protocol schema compatibility check passed.");
    return;
  }

  console.error(`Protocol schema compatibility check failed (${result.breaking.length} breaking change(s)):`);
  for (const issue of result.breaking) {
    console.error(`  - [${issue.rule}] ${issue.path}: ${issue.message}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}

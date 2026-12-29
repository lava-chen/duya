#!/usr/bin/env node
/**
 * Generate zero-dependency Python 3.9+ protocol types from kernel JSON Schema.
 *
 * Usage:
 *   node scripts/generate-python-types.mjs [--schema <path>] [--out <path>] [--check]
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_SCHEMA_PATH = path.join(REPO_ROOT, "kernel/protocol/v1/schema.json");
const DEFAULT_OUT_PATH = path.join(
  REPO_ROOT,
  "sdk/python/duya_harness_sdk/protocol_types.py",
);

const DEFAULT_CONSTANTS = {
  PROTOCOL_VERSION: "1",
  MAX_FRAME_BYTES: 4_194_304,
  DEFAULT_LEASE_TTL_MS: 15_000,
  DEFAULT_HEARTBEAT_INTERVAL_MS: 5_000,
};

const PYTHON_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally",
  "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
  "match", "case", "type",
]);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseArgs(argv) {
  const opts = {
    schema: DEFAULT_SCHEMA_PATH,
    out: DEFAULT_OUT_PATH,
    check: false,
    constants: { ...DEFAULT_CONSTANTS },
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--schema" && i + 1 < argv.length) {
      opts.schema = path.resolve(argv[++i]);
    } else if (arg === "--out" && i + 1 < argv.length) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--protocol-version" && i + 1 < argv.length) {
      opts.constants.PROTOCOL_VERSION = argv[++i];
    } else if (arg === "--max-frame-bytes" && i + 1 < argv.length) {
      opts.constants.MAX_FRAME_BYTES = Number(argv[++i]);
    } else if (arg === "--lease-ttl-ms" && i + 1 < argv.length) {
      opts.constants.DEFAULT_LEASE_TTL_MS = Number(argv[++i]);
    } else if (arg === "--heartbeat-interval-ms" && i + 1 < argv.length) {
      opts.constants.DEFAULT_HEARTBEAT_INTERVAL_MS = Number(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function pyString(value) {
  // Use JSON string quoting, escaping backslashes/quotes identically to Python double-quoted strings.
  return JSON.stringify(String(value));
}

function pyLiteralValue(value) {
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "Any";
  if (typeof value === "string") return pyString(value);
  return null;
}

function isValidPyIdentifier(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !PYTHON_KEYWORDS.has(name);
}

function sanitizeIdent(raw) {
  const cleaned = String(raw)
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "Type";
  const prefixed = /^[0-9]/.test(cleaned) ? `T_${cleaned}` : cleaned;
  return PYTHON_KEYWORDS.has(prefixed) ? `${prefixed}_` : prefixed;
}

function pascalCase(raw) {
  const parts = String(raw).split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return "Variant";
  return parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

function resolveRefName(ref) {
  if (typeof ref !== "string") return null;
  if (ref.startsWith("#/definitions/")) {
    return ref.slice("#/definitions/".length);
  }
  if (ref.startsWith("#/$defs/")) {
    return ref.slice("#/$defs/".length);
  }
  return null;
}

function dedupe(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function makeUnionExpr(types) {
  const unique = dedupe(types);
  if (unique.length === 0) return "Any";
  if (unique.length === 1) return unique[0];
  if (unique.includes("Any")) return "Any";
  const nonNone = unique.filter((t) => t !== "None");
  const hasNone = nonNone.length !== unique.length;
  // Collapse adjacent/separate Literal[...] members into a single Literal[...] for readability.
  const literalItems = [];
  const otherItems = [];
  for (const t of nonNone) {
    if (t.startsWith("Literal[") && t.endsWith("]")) {
      literalItems.push(t.slice("Literal[".length, -1));
    } else {
      otherItems.push(t);
    }
  }
  const merged = dedupe([
    ...(literalItems.length > 0 ? [`Literal[${dedupe(literalItems).join(", ")}]`] : []),
    ...otherItems,
  ]);
  if (hasNone) {
    if (merged.length === 0) return "None";
    if (merged.length === 1) return `Optional[${merged[0]}]`;
    return `Optional[Union[${merged.join(", ")}]]`;
  }
  if (merged.length === 1) return merged[0];
  return `Union[${merged.join(", ")}]`;
}

function sanitizeDoc(text) {
  if (!text) return null;
  return String(text).replace(/\r?\n/g, " ").replace(/"""/g, '\\"\\"\\"').trim();
}

function generatePythonTypes(schema, constants) {
  const defs = schema.definitions ?? schema.$defs ?? {};
  const rawNames = Object.keys(defs).sort(compareAscii);

  const nameMap = new Map();
  const usedNames = new Set();
  for (const raw of rawNames) {
    let candidate = sanitizeIdent(raw);
    let idx = 2;
    while (usedNames.has(candidate)) {
      candidate = `${sanitizeIdent(raw)}_${idx++}`;
    }
    usedNames.add(candidate);
    nameMap.set(raw, candidate);
  }

  // Helper declarations generated for nested object/union variants.
  const emitted = new Map(); // name -> { code, deps: Set<string>, isClass: boolean }
  const reservedNames = new Set(usedNames);

  function reserveName(preferred) {
    const keepLeadingUnderscore = String(preferred).startsWith("_");
    const base = keepLeadingUnderscore ? `_${sanitizeIdent(preferred)}` : sanitizeIdent(preferred);
    let candidate = base;
    let idx = 2;
    while (reservedNames.has(candidate)) {
      candidate = `${base}_${idx++}`;
    }
    reservedNames.add(candidate);
    return candidate;
  }

  function expandDiscriminatorSuffix(branch, index) {
    if (branch && typeof branch === "object" && branch.properties) {
      for (const key of ["kind", "frame", "status", "mode", "type", "op"]) {
        const prop = branch.properties[key];
        if (!prop || typeof prop !== "object") continue;
        if (typeof prop.const === "string") return pascalCase(prop.const);
        if (Array.isArray(prop.enum) && prop.enum.length === 1 && typeof prop.enum[0] === "string") {
          return pascalCase(prop.enum[0]);
        }
      }
    }
    return `Variant${index + 1}`;
  }

  function mergeObjectBase(base, branch) {
    if (!branch || typeof branch !== "object") return branch;
    const { oneOf: _dropOneOf, anyOf: _dropAnyOf, ...baseRest } = base;
    void _dropOneOf;
    void _dropAnyOf;
    const baseProps = baseRest.properties && typeof baseRest.properties === "object" ? baseRest.properties : {};
    const branchProps = branch.properties && typeof branch.properties === "object" ? branch.properties : {};
    const req = dedupe([
      ...(Array.isArray(baseRest.required) ? baseRest.required : []),
      ...(Array.isArray(branch.required) ? branch.required : []),
    ]);
    return {
      ...branch,
      type: "object",
      properties: { ...baseProps, ...branchProps },
      ...(req.length > 0 ? { required: req } : {}),
    };
  }

  function emitTypedDict(className, node, deps) {
    const props = node.properties && typeof node.properties === "object" ? node.properties : {};
    const propKeys = Object.keys(props).sort(compareAscii);
    const requiredSet = new Set(Array.isArray(node.required) ? node.required : []);
    const doc = sanitizeDoc(node.description);

    if (propKeys.length === 0) {
      if (node.additionalProperties && typeof node.additionalProperties === "object") {
        const valType = typeExpr(node.additionalProperties, `${className}Value`, deps);
        emitted.set(className, {
          isClass: false,
          deps: new Set(deps),
          code: `${className} = Dict[str, ${valType}]`,
        });
        return;
      }
      const lines = [`class ${className}(TypedDict, total=False):`];
      if (doc) lines.push(`    """${doc}"""`);
      lines.push("    pass");
      emitted.set(className, { isClass: true, deps: new Set(), code: lines.join("\n") });
      return;
    }

    const reqKeys = propKeys.filter((k) => requiredSet.has(k));
    const optKeys = propKeys.filter((k) => !requiredSet.has(k));
    const hasUnsafeKey = propKeys.some((k) => !isValidPyIdentifier(k));

    const renderedProps = new Map();
    for (const key of propKeys) {
      renderedProps.set(key, typeExpr(props[key], `${className}${pascalCase(key)}`, deps));
    }

    if (hasUnsafeKey) {
      // Functional TypedDict supports arbitrary dict keys (including Python keywords).
      if (reqKeys.length > 0 && optKeys.length > 0) {
        const allEntries = propKeys.map((k) => `${pyString(k)}: ${renderedProps.get(k)}`).join(", ");
        // Emit functional fallback with total=False so Python 3.9+ parses keyword keys cleanly.
        emitted.set(className, {
          isClass: false,
          deps: new Set(deps),
          code: `${className} = TypedDict(${pyString(className)}, {${allEntries}}, total=False)`,
        });
        return;
      }
      const totalFlag = optKeys.length === propKeys.length ? ", total=False" : "";
      const entries = propKeys.map((k) => `${pyString(k)}: ${renderedProps.get(k)}`).join(", ");
      emitted.set(className, {
        isClass: false,
        deps: new Set(deps),
        code: `${className} = TypedDict(${pyString(className)}, {${entries}}${totalFlag})`,
      });
      return;
    }

    // Standard class-based TypedDict split keeps Python 3.9+ compatibility without NotRequired.
    if (reqKeys.length > 0 && optKeys.length > 0) {
      const reqBase = reserveName(`_${className}Required`);
      const lines = [`class ${reqBase}(TypedDict):`];
      for (const key of reqKeys) {
        lines.push(`    ${key}: ${renderedProps.get(key)}`);
      }
      lines.push("");
      lines.push(`class ${className}(${reqBase}, total=False):`);
      if (doc) lines.push(`    """${doc}"""`);
      for (const key of optKeys) {
        lines.push(`    ${key}: ${renderedProps.get(key)}`);
      }
      emitted.set(className, { isClass: true, deps: new Set(), code: lines.join("\n") });
      return;
    }

    const totalSuffix = optKeys.length === propKeys.length ? ", total=False" : "";
    const lines = [`class ${className}(TypedDict${totalSuffix}):`];
    if (doc) lines.push(`    """${doc}"""`);
    for (const key of propKeys) {
      lines.push(`    ${key}: ${renderedProps.get(key)}`);
    }
    emitted.set(className, { isClass: true, deps: new Set(), code: lines.join("\n") });
  }

  function typeExpr(node, hintName, deps) {
    if (node === true || node === undefined || node === null) return "Any";
    if (node === false) return "Any";

    if (typeof node.$ref === "string") {
      const targetRaw = resolveRefName(node.$ref);
      if (targetRaw && nameMap.has(targetRaw)) {
        const target = nameMap.get(targetRaw);
        deps.add(target);
        return target;
      }
      return "Any";
    }

    if ("const" in node) {
      const lit = pyLiteralValue(node.const);
      return lit === null ? "Any" : lit === "None" ? "None" : `Literal[${lit}]`;
    }

    if (Array.isArray(node.enum)) {
      const literals = [];
      let allSimple = true;
      for (const item of node.enum) {
        const lit = pyLiteralValue(item);
        if (lit === null) {
          allSimple = false;
          break;
        }
        literals.push(lit);
      }
      if (allSimple && literals.length > 0) {
        const nonNone = literals.filter((l) => l !== "None");
        const hasNone = nonNone.length !== literals.length;
        if (nonNone.length === 0) return "None";
        const litExpr = `Literal[${dedupe(nonNone).join(", ")}]`;
        return hasNone ? `Optional[${litExpr}]` : litExpr;
      }
      return "Any";
    }

    if (Array.isArray(node.allOf) && node.allOf.length > 0) {
      if (node.allOf.length === 1) {
        return typeExpr(node.allOf[0], hintName, deps);
      }
      // Collapse object-only allOf into a single TypedDict.
      const mergedProps = {};
      const mergedReq = [];
      let allObj = true;
      for (const part of node.allOf) {
        if (part && part.type === "object" && part.properties) {
          Object.assign(mergedProps, part.properties);
          if (Array.isArray(part.required)) mergedReq.push(...part.required);
        } else {
          allObj = false;
          break;
        }
      }
      if (allObj && Object.keys(mergedProps).length > 0) {
        const subName = reserveName(hintName);
        emitTypedDict(subName, { type: "object", properties: mergedProps, required: dedupe(mergedReq) }, new Set());
        deps.add(subName);
        return subName;
      }
      return typeExpr(node.allOf[0], hintName, deps);
    }

    const branches = Array.isArray(node.oneOf)
      ? node.oneOf
      : Array.isArray(node.anyOf)
        ? node.anyOf
        : null;
    if (branches) {
      const types = [];
      for (let i = 0; i < branches.length; i++) {
        let branch = branches[i];
        if (node.type === "object" && branch && typeof branch === "object") {
          branch = mergeObjectBase(node, branch);
        }
        const suffix = expandDiscriminatorSuffix(branch, i);
        const branchHint = `${hintName}${suffix}`;
        const nestedBranches =
          branch && typeof branch === "object"
            ? Array.isArray(branch.oneOf)
              ? branch.oneOf
              : Array.isArray(branch.anyOf)
                ? branch.anyOf
                : null
            : null;
        if (nestedBranches) {
          // Recursively expand nested discriminated unions (e.g. WireFrame push variants).
          types.push(typeExpr(branch, branchHint, deps));
        } else if (branch && typeof branch === "object" && branch.type === "object" && branch.properties) {
          const subName = reserveName(branchHint);
          const subDeps = new Set();
          emitTypedDict(subName, branch, subDeps);
          deps.add(subName);
          types.push(subName);
        } else {
          types.push(typeExpr(branch, branchHint, deps));
        }
      }
      return makeUnionExpr(types);
    }

    if (Array.isArray(node.type)) {
      const mapped = node.type.map((t) => typeExpr({ ...node, type: t }, hintName, deps));
      return makeUnionExpr(mapped);
    }

    switch (node.type) {
      case "string":
        return "str";
      case "integer":
        return "int";
      case "number":
        return "float";
      case "boolean":
        return "bool";
      case "null":
        return "None";
      case "array": {
        const itemType = typeExpr(node.items, `${hintName}Item`, deps);
        return `List[${itemType}]`;
      }
      case "object": {
        if (node.properties && typeof node.properties === "object" && Object.keys(node.properties).length > 0) {
          const subName = reserveName(hintName);
          const subDeps = new Set();
          emitTypedDict(subName, node, subDeps);
          deps.add(subName);
          return subName;
        }
        if (node.additionalProperties && typeof node.additionalProperties === "object") {
          const valType = typeExpr(node.additionalProperties, `${hintName}Value`, deps);
          return `Dict[str, ${valType}]`;
        }
        return "Dict[str, Any]";
      }
      default:
        return "Any";
    }
  }

  for (const rawName of rawNames) {
    const pyName = nameMap.get(rawName);
    const def = defs[rawName];
    const deps = new Set();
    if (
      def &&
      typeof def === "object" &&
      def.type === "object" &&
      !Array.isArray(def.oneOf) &&
      !Array.isArray(def.anyOf) &&
      (def.properties || !def.additionalProperties)
    ) {
      emitTypedDict(pyName, def, deps);
      continue;
    }

    const expr = typeExpr(def, pyName, deps);
    const doc = sanitizeDoc(def?.description);
    const lines = [];
    if (doc) lines.push(`# ${doc}`);
    lines.push(`${pyName} = ${expr}`);
    emitted.set(pyName, { isClass: false, deps, code: lines.join("\n") });
  }

  // Emit root bundle type if present and not colliding with a definition name.
  let rootName = null;
  if (schema.type === "object" && schema.properties && typeof schema.properties === "object") {
    rootName = reserveName(schema.title ?? "ProtocolSchemaBundle");
    emitTypedDict(rootName, schema, new Set());
  }

  // Topologically sort non-class aliases after their dependencies to prevent import-time NameError.
  // Class TypedDicts use `from __future__ import annotations`, so their fields are deferred strings.
  const allNames = Array.from(emitted.keys()).sort(compareAscii);
  const classNames = allNames.filter((n) => emitted.get(n).isClass);
  const aliasNames = allNames.filter((n) => !emitted.get(n).isClass);

  const orderedAliases = [];
  const placed = new Set(classNames);
  const remaining = new Set(aliasNames);

  while (remaining.size > 0) {
    let progressed = false;
    const candidates = Array.from(remaining).sort(compareAscii);
    for (const name of candidates) {
      const deps = emitted.get(name).deps;
      let ready = true;
      for (const dep of deps) {
        if (!placed.has(dep) && emitted.has(dep)) {
          ready = false;
          break;
        }
      }
      if (ready) {
        orderedAliases.push(name);
        placed.add(name);
        remaining.delete(name);
        progressed = true;
        break;
      }
    }
    if (!progressed) {
      // Break cycles deterministically by quoting unresolved forward references in the chosen alias.
      const next = candidates[0];
      orderedAliases.push(next);
      placed.add(next);
      remaining.delete(next);
    }
  }

  // If any alias still references a name defined later, quote that reference so Python 3.9 imports cleanly.
  const finalOrder = [...classNames, ...orderedAliases];
  const definedSoFar = new Set();
  const aliasSet = new Set(allNames);
  const blocks = [];

  for (const name of finalOrder) {
    const entry = emitted.get(name);
    let code = entry.code;
    if (!entry.isClass) {
      // Quote forward references only in alias RHS (TypedDict class annotations are lazy via __future__).
      // Skip already-quoted strings so Literal[...] values are never double-quoted.
      code = code.replace(/^([A-Za-z_][A-Za-z0-9_]* = )(.*)$/m, (_, lhs, rhs) => {
        const patched = rhs.replace(/"(?:\\.|[^"\\])*"|\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (m, tok) => {
          if (tok && aliasSet.has(tok) && !definedSoFar.has(tok) && tok !== name) {
            return pyString(tok);
          }
          return m;
        });
        return `${lhs}${patched}`;
      });
    }
    blocks.push(code);
    definedSoFar.add(name);
  }

  const publicExports = [
    "DEFAULT_HEARTBEAT_INTERVAL_MS",
    "DEFAULT_LEASE_TTL_MS",
    "MAX_FRAME_BYTES",
    "PROTOCOL_VERSION",
    ...finalOrder.filter((n) => !n.startsWith("_")),
  ].sort(compareAscii);

  const header = [
    '"""Generated protocol types for `duya-kerneld`.',
    "",
    "DO NOT EDIT BY HAND. Regenerate with:",
    "    node scripts/generate-python-types.mjs",
    '"""',
    "",
    "from __future__ import annotations",
    "",
    "from typing import Any, Dict, List, Literal, Optional, TypedDict, Union",
    "",
    `PROTOCOL_VERSION: str = ${pyString(constants.PROTOCOL_VERSION)}`,
    `MAX_FRAME_BYTES: int = ${constants.MAX_FRAME_BYTES}`,
    `DEFAULT_LEASE_TTL_MS: int = ${constants.DEFAULT_LEASE_TTL_MS}`,
    `DEFAULT_HEARTBEAT_INTERVAL_MS: int = ${constants.DEFAULT_HEARTBEAT_INTERVAL_MS}`,
    "",
  ].join("\n");

  const allBlock = [
    "__all__ = [",
    ...publicExports.map((n) => `    ${pyString(n)},`),
    "]",
    "",
  ].join("\n");

  return `${header}\n${blocks.join("\n\n")}\n\n${allBlock}`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const raw = fs.readFileSync(opts.schema, "utf8");
  const schema = JSON.parse(raw);
  const generated = generatePythonTypes(schema, opts.constants);

  if (opts.check) {
    if (!fs.existsSync(opts.out)) {
      console.error(`Generated Python protocol types missing: ${opts.out}`);
      console.error("Run: node scripts/generate-python-types.mjs");
      process.exit(1);
    }
    const existing = fs.readFileSync(opts.out, "utf8");
    if (existing !== generated) {
      console.error(`Generated Python protocol types are out of date: ${opts.out}`);
      console.error("Run: node scripts/generate-python-types.mjs");
      process.exit(1);
    }
    console.log(`Python protocol types up to date: ${opts.out}`);
    return;
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, generated, "utf8");
  console.log(`Wrote Python protocol types to ${opts.out}`);
}

main();

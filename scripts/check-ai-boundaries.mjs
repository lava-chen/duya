import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = "packages/ai/src";
const forbidden = /^@duya(?:-ai)?\/(?:client(?:-sdk)?|harness(?:-sdk)?|agent-[^/]+)(?:\/|$)/;
const layers = new Map(Object.entries({
  core: ["core"],
  inference: ["core", "inference"],
  auth: ["core", "auth"],
  catalog: ["core", "auth", "catalog"],
  transport: ["core", "transport"],
  usage: ["core", "usage"],
  providers: ["core", "catalog", "auth", "inference", "providers", "transport", "usage"],
  runtime: ["core", "catalog", "auth", "inference", "providers", "transport", "runtime", "usage"],
  integration: ["core", "catalog", "auth", "inference", "providers", "transport", "runtime", "usage", "integration"],
}));
const slash = input => input.replaceAll("\\", "/");
const layer = file => file.split("/")[0];

export function checkReferences(file, source) {
  const references = [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function add(value) {
    references.push(value && ts.isStringLiteralLike(value) ? value.text : null);
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      add(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  for (const directive of [...tree.referencedFiles, ...tree.typeReferenceDirectives]) references.push(directive.fileName);
  const origin = path.posix.relative(ROOT, slash(file));
  const originLayer = layer(origin);
  const test = originLayer === "testing";
  const reasons = [];
  for (const specifier of references) {
    if (specifier === null) {
      if (!test) reasons.push("non-literal import prevents a static boundary check");
      continue;
    }
    if (forbidden.test(specifier)) {
      reasons.push(`AI cannot depend on a Client or Harness package: ${specifier}`);
      continue;
    }
    if (specifier === "@duya/ai" || specifier.startsWith("@duya/ai/")) {
      if (!test) reasons.push(`internal modules must not import their public facade: ${specifier}`);
      continue;
    }
    if (specifier.startsWith(".") || path.posix.isAbsolute(specifier)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(origin), slash(specifier)));
      if (path.posix.isAbsolute(specifier) || target.startsWith("../")) {
        if (!(test && target.startsWith("../dist/")))
          reasons.push(`AI sources cannot import outside their package source: ${specifier}`);
        continue;
      }
      const allowed = layers.get(originLayer);
      if (allowed && !allowed.includes(layer(target))) reasons.push(`${originLayer} cannot depend on ${layer(target)}: ${specifier}`);
      else if (!test && layer(target) === "testing") reasons.push(`production cannot depend on testing: ${specifier}`);
    } else if (originLayer === "inference" && specifier.startsWith("node:")) {
      reasons.push(`inference contracts must remain platform neutral: ${specifier}`);
    }
  }
  return reasons;
}

export function checkManifest(manifest) {
  const reasons = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, value] of Object.entries(manifest[section] ?? {})) {
      if (forbidden.test(name) || (typeof value === "string" && forbidden.test(value.replace(/^npm:/, "").split(/(?<=.)@/)[0]))) {
        reasons.push(`AI cannot declare Client or Harness dependency: ${name}`);
      }
    }
  }
  return reasons;
}

function* walk(abs, rel) {
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const file = path.join(abs, entry.name);
    const local = `${rel}/${entry.name}`;
    if (entry.isDirectory()) yield* walk(file, local);
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) yield [file, local];
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const absolute = fileURLToPath(new URL(`../${ROOT}/`, import.meta.url));
  const files = [...walk(absolute, ROOT)];
  const manifest = JSON.parse(readFileSync(new URL("../packages/ai/package.json", import.meta.url), "utf8"));
  const errors = [
    ...checkManifest(manifest),
    ...files.flatMap(([abs, rel]) => checkReferences(rel, readFileSync(abs, "utf8")).map(error => `${rel}: ${error}`)),
  ];
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`AI dependency boundaries checked across ${files.length} sources`);
  }
}

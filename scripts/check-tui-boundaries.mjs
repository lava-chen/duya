import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = fileURLToPath(new URL("../", import.meta.url));
const core = "apps/cli/src/tui/engine";
const cli = "apps/cli/src/tui";
const publicCli = new Set(["@duya/protocol", "@duya/harness/protocol", "@duya/harness/traits/artifacts", "@duya/harness/traits/conversation", "@duya/harness/traits/interaction", "@duya/plugin", "@duya/plugin/node", "@duya/ai", "@duya/ai/auth", "@duya/client", "@duya/client/host", "@duya/ai/schema", "@duya/ai/catalog", "node:os", "marked", "marked-cjk-friendly", "lowlight", "highlight.js/lib/languages/javascript", "highlight.js/lib/languages/typescript", "highlight.js/lib/languages/python", "highlight.js/lib/languages/rust", "highlight.js/lib/languages/bash", "highlight.js/lib/languages/json", "highlight.js/lib/languages/css"]);
const localCli = new Set(["apps/cli/src/grants.js"]);
// Coding protocol specialization is strictly confined to `extensions/builtin/coding/`.
const existingProtocolImports = {
  "extensions/builtin/coding/index.ts": ["@duya/agent-coding/protocol"],
};
const violations = [];
const inside = (directory, file) => file === directory || file.startsWith(directory + "/");

function check(directory, file, specifier) {
  const path = file.replaceAll("\\", "/");
  if (!specifier || !ts.isStringLiteralLike(specifier)) {
    violations.push(`${path}: import source is not statically known`);
    return;
  }
  const name = specifier.text;
  const target = name.startsWith(".")
    ? relative(repo, resolve(repo, dirname(path), name)).replaceAll("\\", "/")
    : undefined;
  const targetStem = target?.replace(/\.(js|ts)$/, "");
  let allowed = target !== undefined
    ? inside(directory, target) || (directory === cli && localCli.has(target))
    : inside(core, path)
      ? isBuiltin(name) || name === "string-width"
      : isBuiltin(name) || publicCli.has(name) || existingProtocolImports[path.slice(cli.length + 1)]?.includes(name);

  const encapsulatedPrefixes = [`${cli}/extensions/builtin/`, `${cli}/shells/`];
  if (allowed && targetStem !== undefined) {
    // Built-in extension and shell internals are encapsulated per subdirectory; only builtin/index.ts imports entrypoints.
    for (const prefix of encapsulatedPrefixes) {
      if (targetStem.startsWith(prefix)) {
        const rest = targetStem.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx !== -1) {
          const pkgDir = `${prefix}${rest.slice(0, slashIdx)}`;
          allowed =
            inside(pkgDir, path) ||
            (rest.slice(slashIdx + 1) === "index" && path === `${cli}/extensions/builtin/index.ts`);
        }
        break;
      }
    }
    if (allowed && path === `${cli}/app.ts` && targetStem === "apps/cli/src/grants") {
      allowed = false;
    }
  }
  if (!allowed) violations.push(`${path}: ${name}`);
}

for (const directory of [cli]) {
  for (const file of globSync(`${directory}/**/*.ts`, { cwd: repo, exclude: ["**/*.test.ts"] })) {
    const source = ts.createSourceFile(file, readFileSync(resolve(repo, file), "utf8"), ts.ScriptTarget.Latest, true);
    for (const reference of source.referencedFiles) {
      check(directory, file, ts.factory.createStringLiteral(reference.fileName.startsWith(".") ? reference.fileName : "./" + reference.fileName));
    }
    for (const reference of source.typeReferenceDirectives) {
      if (reference.fileName !== "node") violations.push(`${file}: types reference ${reference.fileName}`);
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        check(directory, file, node.moduleSpecifier);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        check(directory, file, node.argument.literal);
      } else if (ts.isExternalModuleReference(node)) {
        check(directory, file, node.expression);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        check(directory, file, node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
if (violations.length) throw new Error(`TUI import boundary violations:\n${violations.join("\n")}`);

import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = fileURLToPath(new URL("../", import.meta.url));
const uiExtRoot = "packages/ui/src/extensions";
const uiRuntimeRoot = "packages/ui/src/runtime";
const uiShellEngineRoot = "packages/ui/src/shell-engine";
const uiSandboxRoot = "packages/ui/src/sandbox";
const uiShellsRoot = "packages/ui/src/shells";
const builtinPrefix = `${uiExtRoot}/builtin/`;
const pureWallModel = "packages/ui/src/components/layout/panels/layout-model";

const publicUiExt = new Set([
  "react",
  "@xterm/xterm",
  "@xterm/addon-fit",
  "@xterm/xterm/css/xterm.css",
  "react-markdown",
  "remark-gfm",
  "remark-math",
  "rehype-katex",
  "@duya/protocol",
  "@duya/client",
  "@duya/harness/protocol",
  "@duya/harness/traits/artifacts",
  "@duya/harness/traits/conversation",
  "@duya/harness/traits/interaction",
  "@duya/plugin",
]);

const encapsulatedPrefixes = [`${uiExtRoot}/builtin/`, `${uiShellsRoot}/`];
const violations = [];
const inside = (directory, file) => file === directory || file.startsWith(directory + "/");

function check(file, specifier) {
  const path = file.replaceAll("\\", "/");
  if (!specifier || !ts.isStringLiteralLike(specifier)) {
    violations.push(`${path}: import source is not statically known`);
    return;
  }
  const name = specifier.text;

  const target = name.startsWith(".")
    ? relative(repo, resolve(repo, dirname(path), name)).replaceAll("\\", "/")
    : undefined;
  const targetStem = target?.replace(/\.(js|ts|tsx)$/, "");

  let allowed;
  if (targetStem !== undefined) {
    allowed =
      inside(uiExtRoot, targetStem) ||
      inside(uiRuntimeRoot, targetStem) ||
      inside(uiShellEngineRoot, targetStem) ||
      inside(uiSandboxRoot, targetStem) ||
      inside(uiShellsRoot, targetStem) ||
      (path === `${builtinPrefix}markdown/index.tsx` && targetStem === "packages/ui/src/agent/markdown") ||
      (path === `${uiExtRoot}/host-context.ts` && targetStem === "packages/ui/src/shell/theme-overrides") ||
      (path === `${uiShellEngineRoot}/wall-layout.ts` && targetStem === pureWallModel);

    // Built-in extension and shell internals are encapsulated per subdirectory.
    if (allowed) {
      for (const prefix of encapsulatedPrefixes) {
        if (targetStem.startsWith(prefix)) {
          const rest = targetStem.slice(prefix.length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx !== -1) {
            const pkgDir = `${prefix}${rest.slice(0, slashIdx)}`;
            allowed =
              inside(pkgDir, path) ||
              (rest.slice(slashIdx + 1) === "index" && path === `${builtinPrefix}index.ts`);
          }
          break;
        }
      }
    }

    // Core shell-engine and sandbox never import concrete extensions or shells.
    if (allowed && (inside(uiShellEngineRoot, path) || inside(uiSandboxRoot, path))) {
      if (inside(`${uiExtRoot}/builtin`, targetStem) || inside(uiShellsRoot, targetStem)) {
        allowed = false;
      }
    }
  } else {
    if (isBuiltin(name)) {
      allowed = false;
    } else {
      allowed =
        publicUiExt.has(name);
    }
  }

  if (!allowed) violations.push(`${path}: ${name}`);
}

for (const directory of [uiExtRoot, uiRuntimeRoot, uiShellEngineRoot, uiSandboxRoot, uiShellsRoot]) {
  for (const file of globSync(`${directory}/**/*.{ts,tsx}`, {
    cwd: repo,
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  })) {
    const source = ts.createSourceFile(
      file,
      readFileSync(resolve(repo, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node) {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        check(file, node.moduleSpecifier);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        check(file, node.argument.literal);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      ) {
        check(file, node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

if (violations.length) {
  throw new Error(`UI extension import boundary violations:\n${violations.join("\n")}`);
}

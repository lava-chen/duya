import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = fileURLToPath(new URL("../", import.meta.url));
const uiExtRoot = "packages/client/src/browser-host/extensions";
const uiRuntimeRoot = "packages/client/src/browser-host/runtime";
const uiShellEngineRoot = "packages/client/src/browser-host/shell-engine";
const uiSandboxRoot = "packages/client/src/browser-host/sandbox";
const builtinPrefix = `${uiExtRoot}/builtin/`;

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
  "@duya/client-sdk/ws",
  "@duya/ui/agent",
  "@duya/ui/workspace",
  "@duya/ui/shell",
  "@duya/harness/protocol",
  "@duya/harness/traits/artifacts",
  "@duya/harness/traits/conversation",
  "@duya/harness/traits/interaction",
  "@duya/plugin",
]);

const encapsulatedPrefixes = [`${uiExtRoot}/builtin/`];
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
      ["packages/client/src/core/index", "packages/client/src/browser-host/views"].includes(targetStem);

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
      if (inside(`${uiExtRoot}/builtin`, targetStem)) {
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

for (const directory of [uiExtRoot, uiRuntimeRoot, uiShellEngineRoot, uiSandboxRoot]) {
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

// Portable views must stay independent of apps, runtime and the legacy tree.
const componentRoots = ["primitives", "settings", "shell", "workspace", "agent"]
  .map(directory => `packages/ui/src/${directory}`);
const visualDependencies = new Set([
  "react", "react-dom", "@floating-ui/react", "lucide-react", "react-markdown",
  "remark-gfm", "remark-math", "rehype-katex",
]);
for (const directory of componentRoots) {
  for (const file of globSync(`${directory}/**/*.{ts,tsx}`, { cwd: repo, exclude: ["**/*.test.ts", "**/*.test.tsx"] })) {
    const source = ts.createSourceFile(file, readFileSync(resolve(repo, file), "utf8"), ts.ScriptTarget.Latest, true);
    function checkComponentImport(specifier) {
      if (!specifier || !ts.isStringLiteralLike(specifier)) {
        violations.push(`${file}: dynamic component dependencies must be statically known`);
        return;
      }
      const name = specifier.text;
      const target = name.startsWith(".") ? relative(repo, resolve(repo, dirname(file), name)).replaceAll("\\", "/") : undefined;
      if (target ? !componentRoots.some(root => inside(root, target)) : !visualDependencies.has(name)) {
        violations.push(`${file}: non-visual dependency ${name}`);
      }
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        checkComponentImport(node.moduleSpecifier);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        checkComponentImport(node.argument.literal);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        checkComponentImport(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

if (violations.length) {
  throw new Error(`UI extension import boundary violations:\n${violations.join("\n")}`);
}

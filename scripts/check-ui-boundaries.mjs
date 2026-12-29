import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = fileURLToPath(new URL("../", import.meta.url));
const uiSdkRoot = "packages/ui/src";
const browserHostRoot = "packages/client/src/browser-host";
const codingUiRoot = "agents/coding/src/ui";
const codingViewsPrefix = `${codingUiRoot}/views/`;
const codingWorkbenchRoot = `${codingUiRoot}/workbench`;

const visualDependencies = new Set([
  "react",
  "react-dom",
  "@floating-ui/react",
  "lucide-react",
  "lowlight", // Browser-only tokenization for syntax-highlighted text.
  "react-markdown",
  "remark-gfm",
  "remark-math",
  "remark-cjk-friendly/parseOnly", // Browser-only Markdown parsing for CJK emphasis.
  "rehype-katex",
]);

const uiSdkContractDependencies = new Set([
  ...visualDependencies,
  "@duya/plugin/session",
  "@duya-ai/protocol",
]);

const browserHostDependencies = new Set([
  "react",
  "react-dom",
  "@duya/ui",
  "@duya/ui/primitives",
  "@duya/ui/settings",
  "@duya/ui/shell",
  "@duya/ui/workspace",
  "@duya/ui/agent",
  "@duya/ui/styles.css",
  "@duya-ai/client-sdk/ws",
  "@duya-ai/client-sdk/models", // Read-only Host catalog, browser-safe.
  "@duya/ai/catalog/builtin", // Model metadata only; no adapters, auth, or Node runtime.
  "@duya/plugin",
  "@duya/plugin/session",
  "@duya-ai/protocol",
]);

// The credential-free App protocol is bound only at the trusted browser Host
// boundary. Do not add this import to the portable UI or bundled Coding UI.
const browserHostAppProtocolBinders = new Set([
  `${browserHostRoot}/sandbox/frame.tsx`,
  `${browserHostRoot}/sandbox/app-session-adapter.ts`,
  `${browserHostRoot}/sandbox/installed-app-port.ts`,
]);

const codingUiDependencies = new Set([
  ...visualDependencies,
  "@duya/plugin/session",
  "@xterm/xterm",
  "@xterm/addon-fit",
  "@xterm/xterm/css/xterm.css",
  "@duya/ui",
  "@duya/ui/primitives",
  "@duya/ui/settings",
  "@duya/ui/shell",
  "@duya/ui/workspace",
  "@duya/ui/agent",
  "@duya-ai/protocol",
]);

const violations = [];
const inside = (directory, file) => file === directory || file.startsWith(directory + "/");

function visitImports(file, onSpecifier) {
  const source = ts.createSourceFile(
    file,
    readFileSync(resolve(repo, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  function visit(node) {
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      onSpecifier(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      onSpecifier(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      onSpecifier(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function resolveRelative(file, specifierText) {
  if (!specifierText.startsWith(".")) return undefined;
  return relative(repo, resolve(repo, dirname(file), specifierText))
    .replaceAll("\\", "/")
    .replace(/\.(js|ts|tsx)$/, "");
}

// 1. Portable UI visual components must stay pure visual (no SDK/client/app deps).
const componentRoots = ["primitives", "settings", "shell", "workspace", "agent"]
  .map((directory) => `${uiSdkRoot}/${directory}`);

for (const directory of componentRoots) {
  for (const file of globSync(`${directory}/**/*.{ts,tsx}`, {
    cwd: repo,
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  })) {
    visitImports(file, (specifier) => {
      if (!specifier || !ts.isStringLiteralLike(specifier)) {
        violations.push(`${file}: dynamic component dependencies must be statically known`);
        return;
      }
      const name = specifier.text;
      const target = resolveRelative(file, name);
      if (target ? !componentRoots.some((root) => inside(root, target)) : !visualDependencies.has(name)) {
        violations.push(`${file}: non-visual dependency ${name}`);
      }
    });
  }
}

// 2. @duya/ui SDK root & contracts must never import @duya/client, transport libraries, apps/*, or agents/*.
for (const file of globSync(`${uiSdkRoot}/*.{ts,tsx}`, {
  cwd: repo,
  exclude: ["**/*.test.ts", "**/*.test.tsx"],
})) {
  visitImports(file, (specifier) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      violations.push(`${file}: dynamic dependency must be statically known`);
      return;
    }
    const name = specifier.text;
    const target = resolveRelative(file, name);
    const allowed = target !== undefined
      ? inside(uiSdkRoot, target)
      : !isBuiltin(name) && uiSdkContractDependencies.has(name);
    if (!allowed) violations.push(`${file}: ${name}`);
  });
}

// 3. @duya/client browser-host must never import agents/*, apps/*, @duya/tui, or Node builtins.
for (const file of globSync(`${browserHostRoot}/**/*.{ts,tsx}`, {
  cwd: repo,
  exclude: ["**/*.test.ts", "**/*.test.tsx"],
})) {
  visitImports(file, (specifier) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      violations.push(`${file}: dynamic dependency must be statically known`);
      return;
    }
    const name = specifier.text;
    const target = resolveRelative(file, name);
    const allowed = target !== undefined
      ? inside(browserHostRoot, target) || target === "packages/client/src/core/index"
      : !isBuiltin(name) && (
        browserHostDependencies.has(name) ||
        (name === "@duya-ai/client-sdk/app" && browserHostAppProtocolBinders.has(file.replaceAll("\\", "/")))
      );
    if (!allowed) violations.push(`${file}: ${name}`);
  });
}

// 4. Coding Agent UI must stay decoupled from @duya/client, @duya/tui, apps/*, and Node builtins.
for (const file of globSync(`${codingUiRoot}/**/*.{ts,tsx}`, {
  cwd: repo,
  exclude: ["**/*.test.ts", "**/*.test.tsx"],
})) {
  const normalized = file.replaceAll("\\", "/");
  visitImports(normalized, (specifier) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      violations.push(`${normalized}: dynamic dependency must be statically known`);
      return;
    }
    const name = specifier.text;
    const target = resolveRelative(normalized, name);
    let allowed;
    if (target !== undefined) {
      allowed =
        inside(codingUiRoot, target) ||
        inside("agents/coding/src/presentation", target) ||
        ["agents/coding/src/protocol", "agents/coding/src/permissions", "agents/coding/duya-plugin.json"].includes(target);
      if (allowed && target.startsWith(codingViewsPrefix)) {
        const rest = target.slice(codingViewsPrefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx !== -1) {
          const pkgDir = `${codingViewsPrefix}${rest.slice(0, slashIdx)}`;
          allowed =
            inside(pkgDir, normalized) ||
            (rest.slice(slashIdx + 1) === "index" && normalized === `${codingViewsPrefix}index.ts`);
        }
      }
      if (allowed && inside(codingWorkbenchRoot, normalized) && inside(`${codingUiRoot}/views`, target)) {
        allowed = normalized === `${codingWorkbenchRoot}/runtime/activation.tsx` && target === `${codingViewsPrefix}index`;
      }
    } else {
      const pdfRendererDependency = normalized === `${codingUiRoot}/attachment-pdf.ts`
        && (name === "pdfjs-dist" || name === "pdfjs-dist/build/pdf.worker.min.mjs?url");
      // Only the browser PDF renderer may bind the lazily loaded library and its local worker.
      allowed = !isBuiltin(name) && (codingUiDependencies.has(name) || pdfRendererDependency);
    }
    if (!allowed) violations.push(`${normalized}: ${name}`);
  });
}

if (violations.length) {
  throw new Error(`UI extension import boundary violations:\n${violations.join("\n")}`);
}

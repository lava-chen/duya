import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const exclusions = ["**/node_modules/**", "**/dist/**", "**/target/**", "**/.next/**", "**/.git/**"];
const sourceFiles = globSync("{agents,packages,apps,sdk}/**/*.{ts,tsx,cts,mts,js,jsx,cjs,mjs}", {
  cwd: root, exclude: exclusions,
});
const manifests = globSync("{agents,packages,apps,sdk}/**/package.json", { cwd: root, exclude: exclusions });
const groups = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const agentPackages = new Set(manifests.filter(file => file.startsWith("agents/")).map(file =>
  JSON.parse(readFileSync(resolve(root, file), "utf8")).name));
const retiredPackage = /^@duya\/(?:harness|protocol|harness-sdk|client-sdk)(?:\/|$)/;
const clientPackages = /^(?:@duya\/client|@duya-ai\/client-sdk)(?:\/|$)/;
const violations = [];
const isInside = (file, dir) => file === dir || file.startsWith(dir + "/");

function checkEdge(file, specifier, line) {
  const target = specifier.startsWith(".") || specifier.startsWith("/")
    ? relative(root, resolve(root, dirname(file), specifier)).split("\\").join("/")
    : "";
  const at = line === undefined ? file : `${file}:${line}`;
  if (retiredPackage.test(specifier) || /(^|\/)duya[-_]sdk(?:\/|$)/.test(specifier)) {
    violations.push(`${at} references the retired package (${specifier})`);
  }
  if (isInside(file, "agents") &&
      (clientPackages.test(specifier) || isInside(target, "packages/client") ||
       isInside(target, "sdk/typescript/packages/client-sdk"))) {
    violations.push(`${at} depends on Client (${specifier})`);
  }
  const packageName = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  if (isInside(file, "packages/client") &&
      (isInside(target, "agents") || packageName.startsWith("@duya/agent-") || agentPackages.has(packageName))) {
    violations.push(`${at} depends on an Agent (${specifier})`);
  }
}

for (const file of manifests) {
  const manifest = JSON.parse(readFileSync(resolve(root, file), "utf8"));
  for (const group of groups) {
    for (const [name, target] of Object.entries(manifest[group] ?? {})) {
      checkEdge(file, name);
      if (target.startsWith("file:")) checkEdge(file, target.slice("file:".length));
      if (target.startsWith("npm:")) checkEdge(file, target.slice("npm:".length).split("@").slice(0, 2).join("@"));
    }
  }
}

for (const file of sourceFiles) {
  const source = ts.createSourceFile(file, readFileSync(resolve(root, file), "utf8"), ts.ScriptTarget.Latest, true);
  const checkNode = node => {
    if (node && ts.isStringLiteralLike(node)) {
      checkEdge(file, node.text, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
  };
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) checkNode(node.moduleSpecifier);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) checkNode(node.argument.literal);
    else if (ts.isExternalModuleReference(node)) checkNode(node.expression);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) checkNode(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

const kernelFiles = globSync("kernel/**/*.{rs,toml,lock,sh,md,txt,json,mjs,js,ts,py,yml,yaml}", {
  cwd: root, exclude: exclusions,
});
for (const file of kernelFiles) {
  const lines = readFileSync(resolve(root, file), "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (/\bcoding\b/i.test(line)) violations.push(`${file}:${index + 1} references Coding`);
  }
}

// Audit active project files, including manifests, scripts and documentation.
const retiredNames = [
  new RegExp("@duya/" + "(?:harness|protocol|harness-sdk|client-sdk)(?=$|[^a-zA-Z0-9_-])"),
  new RegExp("duya" + "[-_]sdk(?=$|[^a-zA-Z0-9_-])"),
];
const auditFiles = globSync("**/*.{ts,tsx,js,mjs,cjs,json,toml,yml,yaml,md,py,rs,sh}", {
  cwd: root, exclude: [...exclusions, ".codegraph/**", ".cache/**", "**/*.tsbuildinfo"],
});
// The Python distribution now uses the retired JavaScript SDK's spelling.
const pythonDistributionMentions = new Map([
  ["README.md", /^\| A Python Harness \| `python -m pip install duya\-sdk==0\.1\.0` \|$/],
  ["sdk/python/pyproject.toml", /^name = "duya\-sdk"$/],
  ["sdk/python/README.md", /^(?:# duya\-sdk$|pip install duya\-sdk==0\.1\.0$|`duya\-sdk` uses only the Python standard library|\| `duya\-sdk` \| `duya\-kerneld` protocol \| Python \| Runtime dependencies \|$)/],
  ["CONTRIBUTING.md", /^- Python SDK: .*publishes `duya\-sdk` to PyPI/],
  ["docs/compatibility.md", /^(?:\| \*\*Beta\*\* \| .*`duya\-sdk` Python parity methods|\| `duya\-sdk` \(Python: `duya_harness_sdk`\) \| `0\.1\.0` \| `"1"` \|$|  - `python\/v<version>` .*`duya\-sdk` on PyPI|- Python SDK \(`duya\-sdk` \/ `duya_harness_sdk`\)$)/],
  ["docs/release-history.md", /^\| PyPI \| `python\/v\*` \| \[`duya\-sdk`\]\(https:\/\/pypi\.org\/project\/duya\-sdk\/\) \|$/],
  ["kernel/docs/spec.md", /^- \*\*`sdk\/python\/`\*\*: Zero\-dependency Python SDK \(`duya\-sdk`, import$/],
  ["kernel/docs/harness-implementation-notes.md", /^- \*\*Python \(`duya_harness_sdk` \/ `duya\-sdk`\)\*\*:/],
  ["scripts/verify-packages-standalone.mjs", /^  run\(python, .*importlib\.metadata.*import duya_harness_sdk; print\('duya\-sdk', version\('duya\-sdk'\)/],
]);
for (const file of auditFiles) {
  const lines = readFileSync(resolve(root, file), "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (retiredNames[0].test(line) || (retiredNames[1].test(line) && !pythonDistributionMentions.get(file)?.test(line))) violations.push(`${file}:${index + 1} contains a retired package name`);
  }
}
if (violations.length) {
  process.stderr.write(violations.join("\n") + "\n");
  process.exitCode = 1;
} else {
  process.stdout.write(`Checked ${manifests.length} manifests, ${sourceFiles.length} source files and ${kernelFiles.length} Kernel files\n`);
  process.stdout.write("0 Agent → Client, 0 Client → Agent, 0 Kernel → Coding, 0 retired package imports\n");
}

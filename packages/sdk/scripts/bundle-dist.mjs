// Copies the private workspace declarations and runtime assets into dist,
// rewriting package specifiers to relative paths so the published package is
// fully self-contained for both runtime and TypeScript consumers.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageDir, "../..");
const distDir = path.join(packageDir, "dist");
const typesDir = path.join(distDir, "types");

const sources = {
  ai: path.join(repoRoot, "packages/ai/dist"),
  harness: path.join(repoRoot, "packages/harness/dist"),
  "harness-sdk": path.join(repoRoot, "kernel/sdks/typescript/packages/harness-sdk"),
  "client-sdk": path.join(repoRoot, "kernel/sdks/typescript/packages/client-sdk"),
  protocol: path.join(repoRoot, "kernel/sdks/typescript/packages/protocol"),
};

const specifiers = new Map([
  ["@duya/protocol", "protocol/index.js"],
  ["@duya/client-sdk", "client-sdk/index.js"],
  ["@duya/client-sdk/ws", "client-sdk/ws.js"],
  ["@duya/harness", "harness/index.js"],
  ["@duya/harness-sdk", "harness-sdk/index.js"],
  ["@duya/ai", "ai/index.js"],
  ["@duya/ai/schema", "ai/schema.js"],
]);

function copyDeclarations(sourceDir, targetDir) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Missing declaration source: ${sourceDir} (build workspace packages first)`);
  }
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyDeclarations(source, target);
    } else if (entry.name.endsWith(".d.ts")) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
}

function copyProtocolDeclarations() {
  const sourceDir = sources.protocol;
  fs.mkdirSync(path.join(typesDir, "protocol"), { recursive: true });
  fs.copyFileSync(
    path.join(sourceDir, "index.d.ts"),
    path.join(typesDir, "protocol/index.d.ts"),
  );

  const generatedSource = path.join(sourceDir, "generated");
  const generatedTarget = path.join(typesDir, "protocol/generated");
  fs.mkdirSync(generatedTarget, { recursive: true });
  for (const entry of fs.readdirSync(generatedSource, { withFileTypes: true })) {
    const source = path.join(generatedSource, entry.name);
    if (entry.isDirectory()) copyGenerated(source, path.join(generatedTarget, entry.name));
    if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      fs.copyFileSync(source, path.join(generatedTarget, `${entry.name.slice(0, -3)}.d.ts`));
    }
  }
}

function copyGenerated(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    if (entry.isDirectory()) {
      copyGenerated(source, path.join(targetDir, entry.name));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      // ts-rs emits type-only .ts files; renaming keeps declaration resolution.
      fs.copyFileSync(source, path.join(targetDir, `${entry.name.slice(0, -3)}.d.ts`));
    }
  }
}

function rewriteSpecifiers(file) {
  const content = fs.readFileSync(file, "utf8");
  const rewritten = content
    .replace(
      /(from\s+|import\s*\(\s*|import\s+)(["'])(@duya\/[^"']+)\2/g,
      (match, prefix, quote, specifier) => {
        const target = specifiers.get(specifier);
        if (!target) return match;
        let relative = path
          .relative(path.dirname(file), path.join(typesDir, target))
          .split(path.sep)
          .join("/");
        if (!relative.startsWith(".")) relative = `./${relative}`;
        return `${prefix}${quote}${relative}${quote}`;
      },
    )
    // Declaration maps are not copied, so drop their dangling references.
    .replace(/\n\/\/# sourceMappingURL=[^\n]*\s*$/, "\n");
  if (/(?:from|import)\s*\(?\s*["']@duya\//.test(rewritten)) {
    throw new Error(`Unresolved @duya specifier in ${file}`);
  }
  fs.writeFileSync(file, rewritten);
}

function rewriteAll(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) rewriteAll(target);
    else if (entry.name.endsWith(".d.ts")) rewriteSpecifiers(target);
  }
}

fs.rmSync(typesDir, { recursive: true, force: true });
copyDeclarations(sources.ai, path.join(typesDir, "ai"));
copyDeclarations(sources.harness, path.join(typesDir, "harness"));
copyDeclarations(sources["harness-sdk"], path.join(typesDir, "harness-sdk"));
copyDeclarations(sources["client-sdk"], path.join(typesDir, "client-sdk"));
copyProtocolDeclarations();
rewriteAll(typesDir);
fs.copyFileSync(path.join(sources.protocol, "schema.json"), path.join(distDir, "schema.json"));

fs.writeFileSync(
  path.join(distDir, "index.d.ts"),
  'export * from "./types/harness/index.js";\nexport * from "./types/harness-sdk/index.js";\n',
);
fs.writeFileSync(
  path.join(distDir, "kernel.d.ts"),
  'export * as protocol from "./types/protocol/index.js";\nexport * as client from "./types/client-sdk/index.js";\n',
);

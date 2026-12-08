import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const marketplace = process.argv[2] && resolve(process.argv[2]);
if (!marketplace) throw new Error("Usage: node apps/desktop/scripts/smoke-presentations.mjs <marketplace checkout>");
const root = await mkdtemp(join(tmpdir(), "duya-presentation-acceptance-"));
try {
  const catalogRoot = join(root, "catalog");
  await mkdir(catalogRoot);
  const catalogFile = join(marketplace, "marketplace-v1.json");
  const catalog = JSON.parse(await readFile(catalogFile, "utf8"));
  const row = catalog.plugins.find(item => item.id === "duya-official.presentations" && item.availability === "installable");
  if (!row) throw new Error("Presentation release is missing");
  const copy = async relative => {
    if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(relative) ||
        relative.split("/").some(part => part === "." || part === "..")) throw new Error("Invalid fixture path");
    const output = join(catalogRoot, relative);
    await mkdir(dirname(output), { recursive: true });
    await cp(join(marketplace, relative), output);
  };
  await copy("marketplace-v1.json");
  await copy(row.artifact.path);
  const artifact = JSON.parse(await readFile(join(catalogRoot, row.artifact.path), "utf8"));
  for (const item of artifact.files) await copy(item.source);
  execFileSync("python3", [join(marketplace, "scripts/test-publish-pptx-preview.py")], {
    cwd: marketplace, stdio: "inherit",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", DUYA_PREVIEW_SMOKE_ROOT: root },
  });
  // The Python test can skip when its fonts/renderers are unavailable. The
  // product smoke does not consider that a verified preview.
  await readFile(join(root, "first", "current.json"));
  await readFile(join(root, "next", "current.json"));
  execFileSync(process.execPath, [fileURLToPath(new URL("./smoke-shell.mjs", import.meta.url))], {
    stdio: "inherit", env: { ...process.env, DUYA_SMOKE_PRESENTATION_ROOT: root,
      DUYA_SMOKE_MODE: "coding-dev", DUYA_SMOKE_HEADLESS: "1", DUYA_SMOKE_WORKBENCH_EXTENSION: "1",
      DUYA_SMOKE_WORKBENCH_WEB: "1" },
  });
} finally {
  await rm(root, { recursive: true, force: true });
}

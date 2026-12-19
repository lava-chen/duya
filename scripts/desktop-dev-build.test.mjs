import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { desktopDevPlan, prepareDesktopDev } from "./desktop-dev-build.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "duya-dev-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, value) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  await write("package.json", { workspaces: ["apps/*", "agents/*", "packages/*"] });
  await write("package-lock.json", {});
  await write("apps/desktop/package.json", { name: "@duya/desktop", dependencies: { "@duya/agent-coding": "*", "@duya/agent-dreaming": "*", "@duya/ui": "*" } });
  for (const agent of ["coding", "dreaming"]) {
    await write(`agents/${agent}/package.json`, { name: `@duya/agent-${agent}`, scripts: { build: "fixture" } });
    await write(`agents/${agent}/src/engine/index.ts`, "export const value = 1;");
    await write(`agents/${agent}/src/ui/style.css`, ".demo {}");
  }
  await write("packages/ui/package.json", { name: "@duya/ui", scripts: { build: "fixture" } });
  await write("packages/ui/src/styles/index.css", ".demo {}");
  await write("apps/desktop/src/main/window.ts", "export const value = 1;");
  await write("apps/desktop/src/renderer/style.css", ".demo {}");
  await write("kernel/crates/kerneld/src/main.rs", "fn main() {}");
  execFileSync("git", ["init", "-q"], { cwd: root });
  const env = {};
  const plan = () => desktopDevPlan(root, env);
  const fakeBuild = async args => {
    const step = plan().steps.find(step => step.args.join() === args.join());
    for (const path of step.required ?? [`${step.outputDir}/index.js`]) await write(path, "built");
  };
  return { root, write, plan, prepare: (runStep = fakeBuild) => prepareDesktopDev({ root, env, runStep }) };
}

test("cold preparation then zero rebuilds; renderer changes remain HMR-only", async t => {
  const { write, prepare } = await fixture(t);
  assert.deepEqual((await prepare()).changed, ["@duya/agent-coding", "@duya/agent-dreaming", "kernel", "electron"]);
  assert.deepEqual((await prepare()).changed, []);
  await write("apps/desktop/src/renderer/style.css", ".demo { color: red; }");
  await write("packages/ui/src/styles/index.css", ".demo { color: green; }");
  await write("agents/coding/src/ui/style.css", ".demo { color: blue; }");
  assert.deepEqual((await prepare()).changed, []);
});

test("selectively invalidates main, engine, and Kernel inputs", async t => {
  const { write, prepare } = await fixture(t);
  await prepare();
  await write("apps/desktop/src/main/window.ts", "export const value = 2;");
  assert.deepEqual((await prepare()).changed, ["electron"]);
  await write("agents/coding/src/engine/new.ts", "export const value = 2;");
  assert.deepEqual((await prepare()).changed, ["@duya/agent-coding", "electron"]);
  await write("kernel/crates/kerneld/src/main.rs", "fn main() { let n = 2; }");
  assert.deepEqual((await prepare()).changed, ["kernel"]);
});

test("missing or replaced generated files cannot reuse a success receipt", async t => {
  const { root, write, prepare } = await fixture(t);
  await prepare();
  await rm(join(root, "apps/desktop/dist-electron/preload.cjs"));
  assert.deepEqual((await prepare()).changed, ["electron"]);
  await write("apps/desktop/dist-electron/main.cjs", "overwritten by another build");
  assert.deepEqual((await prepare()).changed, ["electron"]);
});

test("failed builds do not leave a success receipt", async t => {
  const { write, prepare } = await fixture(t);
  await prepare();
  await write("apps/desktop/src/main/window.ts", "export const value = 3;");
  await assert.rejects(prepare(async () => { throw Error("build failed"); }), /build failed/);
  assert.deepEqual((await prepare()).changed, ["electron"]);
});

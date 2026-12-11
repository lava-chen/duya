import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notebookPresentation } from "@duya/agent-notebook/presentation";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

const root = await mkdtemp(join(tmpdir(), "duya-vault-actions-"));
const vault = join(root, "notes");
let host, handle;
try {
  await mkdir(vault);
  await writeFile(join(vault, "Original.md"), "a note");
  await writeFile(join(vault, "Existing.md"), "do not overwrite");
  host = await preparePluginDev({ dataDir: join(root, "kernel"), ephemeral: true });
  const sessions = host.sessions.withPresentation(notebookPresentation);
  const actor = await sessions.createSession({
    harnessSpec: { type: "template", name: "duya-notebook" }, protocol: "duya.notebook/v1",
    mounts: [{ virtual_path: "/workspace", host_path: vault, mode: "read_write" }],
    metadata: { title: "Notebook folder vault (files v2)" },
    grants: [{ resource_pattern: "/fs", actions: ["stat", "rename", "mkdir"], policy: "allow",
      constraints: { path_prefixes: ["/workspace", vault] }, expires_at_ms: null }],
  });
  handle = await sessions.openSession(actor.actor_id);
  async function change(action, path, target) {
    const id = randomUUID();
    const receipt = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("No receipt for " + action)), 9000);
      const stop = handle.store.subscribe(() => {
        const found = handle.store.getSnapshot().vaultFiles.find(result => result.id === id);
        if (found) finish(null, found);
      });
      function finish(error, result) {
        clearTimeout(timer);
        stop();
        if (error) reject(error); else resolve(result);
      }
      void handle.send({ type: "vault.file", id, path, action, ...(target && { target }) }, id).catch(finish);
    });
    return receipt;
  }
  assert.equal((await change("rename", "Original.md", "Existing.md")).ok, false);
  assert.equal(await readFile(join(vault, "Existing.md"), "utf8"), "do not overwrite");
  const renamed = await change("rename", "Original.md", "Renamed.md");
  assert(renamed.ok, renamed.reason);
  assert.equal(await readFile(join(vault, "Renamed.md"), "utf8"), "a note");
  const trashed = await change("trash", "Renamed.md");
  assert(trashed.ok, trashed.reason);
  assert.equal(await readFile(join(vault, ".trash", "notebook", trashed.id, "Renamed.md"), "utf8"), "a note");
  await assert.rejects(readFile(join(vault, "Renamed.md")), { code: "ENOENT" });
  console.log("Real Kernel: same-folder rename, collision rejection and recoverable trash passed");
} finally {
  await handle?.close();
  await host?.dispose();
  await rm(root, { recursive: true, force: true });
}

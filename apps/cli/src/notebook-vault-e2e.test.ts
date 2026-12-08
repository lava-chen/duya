import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createLocalWorkspaceBinding, DuyaSessionClient } from "@duya/client";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { notebookPresentation } from "../../../agents/notebook/src/presentation.js";
import { bindFolderVault, listVaultFolder, saveVaultNote } from "../../../agents/notebook/src/ui/folder-vault.js";

const worker = path.resolve(import.meta.dirname, "../../../agents/notebook/dist/engine/notebook-cli.js");

it.skipIf(!existsSync(resolveKerneldBinary()) || !existsSync(worker))("browses and safely saves real vault files without enabling model assistance", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "duya-vlt-"));
  const vaultPath = path.join(tmp, "notes");
  await mkdir(path.join(vaultPath, "docs"), { recursive: true });
  await writeFile(path.join(vaultPath, "README.md"), "# Existing\n");
  await writeFile(path.join(vaultPath, "script.py"), "not a note");
  const dataDir = path.join(tmp, "kernel");
  const token = randomBytes(32).toString("hex");
  const daemon = spawn(resolveKerneldBinary(), ["serve", "--data-dir", dataDir, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"],
    { stdio: ["pipe", "ignore", "ignore"] });
  daemon.stdin.end(token);
  let host: Awaited<ReturnType<typeof ensureLocalHost>> | undefined;
  let ws: Awaited<ReturnType<typeof connectWsClient>> | undefined;
  try {
    let endpoint: { wsUrl: string } | undefined;
    await expect.poll(async () => {
      endpoint = await readFile(path.join(dataDir, "kernel-endpoint.json"), "utf8").then(text => JSON.parse(text), () => undefined);
      return Boolean(endpoint);
    }, { timeout: 5000 }).toBe(true);
    host = await ensureLocalHost({
      dataDir, ephemeral: true,
      harnesses: [{ name: "duya-notebook", spec: { type: "command", program: process.execPath, args: [worker], cwd: null, env: {} } }],
    });
    ws = await connectWsClient(endpoint!.wsUrl, { token });
    const client = new DuyaSessionClient(ws, notebookPresentation);
    const vault = await bindFolderVault({ sessions: { workspaceBinding: createLocalWorkspaceBinding } } as Parameters<typeof bindFolderVault>[0], client, vaultPath);
    expect(await listVaultFolder(client, vault, "")).toEqual([
      { kind: "dir", name: "docs", path: "docs" },
      { kind: "file", name: "README.md", path: "README.md" },
    ]);
    const original = await client.readWorkspaceFile(vault.actorId, "README.md");
    expect(original).toBe("# Existing\n");
    expect(await readdir(path.join(vaultPath, "docs"))).toEqual([]);
    await saveVaultNote(client, vault, "docs/New.md", "", null);
    await saveVaultNote(client, vault, "docs/New.md", "first", "");
    await expect(saveVaultNote(client, vault, "docs/New.md", "overwrite", null)).rejects.toThrow();
    await writeFile(path.join(vaultPath, "README.md"), "# External\n");
    await expect(saveVaultNote(client, vault, "README.md", "# Local\n", original)).rejects.toThrow();
    await expect(saveVaultNote(client, vault, "../escape.md", "never", null)).rejects.toThrow();
    expect(await readFile(path.join(vaultPath, "docs/New.md"), "utf8")).toBe("first");
    expect(await readFile(path.join(vaultPath, "README.md"), "utf8")).toBe("# External\n");
    expect(existsSync(path.join(tmp, "escape.md"))).toBe(false);
  } finally {
    ws?.close();
    await host?.dispose();
    if (daemon.exitCode === null && daemon.signalCode === null) { const exited = once(daemon, "exit"); daemon.kill("SIGTERM"); await exited; }
    await rm(tmp, { recursive: true, force: true });
  }
}, 25_000);

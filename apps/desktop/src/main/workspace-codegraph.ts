import { connectClient } from "@duya-ai/client-sdk";
import { ensureMcpProviders, isWorkspaceCodegraph, loadMcpServers, scopedCodegraphRoot } from "@duya/client/host";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

type Decision = "ask" | "trusted" | "restricted" | "unavailable";

export function desktopWorkspaceCodegraph(data: () => string, socket: () => string) {
  let provider: ReturnType<typeof startProvider> | undefined;
  let queue = Promise.resolve();
  let stopped = false;
  let lastAttempt: { path: string; status: "starting" | "failed" | "full" | "ready" } | undefined;
  const mounted = new Map<string, string>();
  const file = () => join(data(), "workspace-tool-trust.json");
  let decisionsCache: {
    filePath: string;
    dev: number;
    ino: number;
    mtimeMs: number;
    size: number;
    store: Record<string, boolean>;
  } | undefined;
  const decisions = (): Record<string, boolean> => {
    const filePath = file();
    let fd: number;
    try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        decisionsCache = undefined;
        return {};
      }
      throw error;
    }
    try {
      const meta = fstatSync(fd);
      if (!meta.isFile() || meta.nlink !== 1 || meta.size > 128 * 1024 ||
          (process.getuid && (meta.uid !== process.getuid() || (meta.mode & 0o077) !== 0))) {
        decisionsCache = undefined;
        throw new Error("Invalid workspace trust file.");
      }
      if (decisionsCache &&
          decisionsCache.filePath === filePath &&
          decisionsCache.dev === meta.dev &&
          decisionsCache.ino === meta.ino &&
          decisionsCache.mtimeMs === meta.mtimeMs &&
          decisionsCache.size === meta.size) {
        return { ...decisionsCache.store };
      }
      decisionsCache = undefined;
      const store = JSON.parse(readFileSync(fd, "utf8"));
      if (!store || typeof store !== "object" || Array.isArray(store) ||
          Object.entries(store).some(([id, value]) => !/^[a-f0-9]{64}$/u.test(id) || typeof value !== "boolean")) {
        throw new Error("Invalid workspace trust file.");
      }
      decisionsCache = { filePath, dev: meta.dev, ino: meta.ino, mtimeMs: meta.mtimeMs, size: meta.size, store };
      return { ...store };
    } finally { closeSync(fd); }
  };
  async function selection(input: string) {
    if (stopped || typeof input !== "string" || !input || input.length > 4096) return null;
    const configs = loadMcpServers(data()).filter(server => server.id === "codegraph");
    const configured = configs.length === 1 ? configs[0] : undefined;
    if (!configured || !isWorkspaceCodegraph(configured) || configured.transport.type !== "stdio") return null;
    const legacyRoot = configured.transport.workspaceIsolation?.root;
    const spec = { ...configured, transport: { ...configured.transport, workspaceIsolation: { root: input } } };
    try {
      const root = await scopedCodegraphRoot(data(), spec);
      const meta = await stat(root, { bigint: true });
      if (!meta.isDirectory()) return null;
      const key = createHash("sha256").update(JSON.stringify([root, String(meta.dev), String(meta.ino)])).digest("hex");
      const decision = decisions()[key];
      const trust: Decision = decision === true ? "trusted" : decision === false ? "restricted"
        : legacyRoot === root ? "trusted" : "ask";
      return { spec: { ...spec, id: "codegraph-" + key.slice(0, 40), displayName: "Codegraph",
        trustReadOnlyHints: true, startupPolicy: "on-demand" as const, idleTimeoutMs: 120_000 }, key, root, trust };
    } catch { return null; }
  }
  async function startProvider() {
    const client = await connectClient(socket());
    try {
      const host = await ensureMcpProviders({ client, dataDir: data(), allowStdio: false, enableWorkspaceStdio: true,
        socketPath: join(data(), `mcp-ws-${process.pid}-${randomUUID().slice(0, 8)}.sock`),
        async beforeToolCall({ serverId }) {
          const workspace = mounted.get(serverId);
          const permit = workspace && await selection(workspace);
          if (!permit || permit.trust !== "trusted" || permit.spec.id !== serverId) {
            throw new Error("This workspace no longer authorizes local project tools.");
          }
        },
      });
      return { host, async stop() { try { await host.stop(); } finally { client.close(); } } };
    } catch (error) { client.close(); throw error; }
  }
  async function prepare(path: string): Promise<string | undefined> {
    const selected = await selection(path);
    if (selected?.trust !== "trusted") return;
    const attempt: NonNullable<typeof lastAttempt> = { path, status: "starting" };
    lastAttempt = attempt;
    try {
      const resource = await mount(path);
      attempt.status = resource ? "ready" : "failed";
      return resource;
    } catch (error) {
      attempt.status = String(error).includes("512 MiB") ? "full" : "failed";
      throw error;
    }
  }
  async function mount(path: string): Promise<string | undefined> {
    const operation = queue.then(async () => {
      const selected = await selection(path);
      if (!selected || selected.trust !== "trusted" || stopped) return;
      if (!provider) provider = startProvider().catch(error => { provider = undefined; throw error; });
      const { host } = await provider;
      const { spec } = selected;
      // Replacing a source is serialized; each trusted workspace has an independent tool binding.
      if (!host.mountController.getMountedPrefixes().has(spec.id)) {
        mounted.delete(spec.id);
        if (mounted.size >= 24) throw new Error("Workspace tool limit reached.");
        if (host.manager.getServerSpec(spec.id)) {
          await host.manager.reconnect(spec.id);
          await host.mountController.flush();
        } else await host.replaceSource(spec.id, [spec]);
        if (!host.mountController.getMountedPrefixes().has(spec.id)) {
          const failure = host.listServers().find(row => row.id === spec.id)?.lastError ?? "";
          throw new Error(/512 MiB/.test(failure) ? "CodeGraph index exceeded 512 MiB."
            : "CodeGraph startup failed. Check the Linux npm runtime, bubblewrap and workspace size.");
        }
        mounted.set(spec.id, selected.root);
      }
      const current = await selection(path);
      const binding = host.manager.getToolBinding(spec.id, "codegraph_explore");
      return current?.trust === "trusted" && current.spec.id === spec.id && binding && mounted.has(spec.id) ? `/ext/mcp/${spec.id}/tools/codegraph_explore/${binding}` : undefined;
    });
    queue = operation.then(() => {}, () => {});
    return operation;
  }
  return {
    async status(path: string): Promise<Decision> { return (await selection(path))?.trust ?? "unavailable"; },
    async decide(path: string, trust: boolean) {
      const selected = await selection(path);
      if (!selected) throw new Error("Choose a valid project folder.");
      const next = decisions();
      if (Object.keys(next).length >= 768 && !(selected.key in next)) throw new Error("Workspace trust limit reached.");
      next[selected.key] = trust;
      const temp = file() + "." + randomUUID();
      try {
        writeFileSync(temp, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600, flush: true });
        renameSync(temp, file());
        decisionsCache = undefined;
      } finally { rmSync(temp, { force: true }); }
      if (!trust) {
        const id = selected.spec.id;
        const operation = queue.then(async () => {
          const started = await provider;
          mounted.delete(id);
          if (lastAttempt?.path === path) lastAttempt = undefined;
          if (started?.host.manager.getServerSpec(id)) await started.host.removeSource(id);
        });
        queue = operation.then(() => {}, () => {});
        await operation;
      }
      return trust ? "trusted" : "restricted";
    },
    prepare,
    async lastStatus(retry: boolean) {
      const last = lastAttempt;
      if (!last || (await selection(last.path))?.trust !== "trusted") return;
      if (retry && (last.status === "failed" || last.status === "full")) await prepare(last.path).catch(() => {});
      return lastAttempt?.status;
    },
    async stop() { stopped = true; await queue; await (await provider?.catch(() => undefined))?.stop(); },
  };
}

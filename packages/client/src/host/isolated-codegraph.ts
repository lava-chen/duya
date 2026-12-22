import { constants, type PathLike } from "node:fs";
import { mkdir, mkdtemp, open, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { StdioTransport, type McpRuntimeServerSpec, type McpTransport } from "@duya/mcp";

const MAX_FILES = 12_000;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const O_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const O_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const ignored = new Set(["node_modules", "target", "dist", "build", "data", "checkpoints", "vendor", "__pycache__", "coverage"]);
const source = /(?:^Makefile$|^Dockerfile$|\.(?:[cm]?[jt]sx?|pyi?|rs|go|c|cc|cpp|h|hpp|java|kt|kts|swift|rb|php|lua|cs|sh|fish|vue|svelte|html|css|scss|sql|toml|ya?ml|json|md|rst|zig|exs?|erl|clj|scala|proto|m|r)$)/iu;

function at(fd: number, name = "") { return `/proc/self/fd/${fd}/${name}`; }
function within(root: string, file: string) {
  const tail = relative(root, file);
  return !tail || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(".." + sep));
}

async function safeWorkspace(root: string, dataDir: string) {
  if (!isAbsolute(root)) throw new Error("Workspace-isolated MCP requires an absolute project directory.");
  const project = await realpath(root);
  if (project !== normalize(root).replace(/\/$/u, "")) throw new Error("Choose the real project directory, not a symbolic link.");
  const data = await realpath(dataDir);
  const home = await realpath(process.env.HOME ?? "/");
  const base = [home, "/tmp", "/var/tmp"].find(dir => dir !== "/" && within(dir, project) && dir !== project);
  if (!base || relative(base, project).split(sep).some(part => part.startsWith(".")) ||
      within(project, data) || within(data, project)) {
    throw new Error("Choose a project directory outside Duya data and system directories.");
  }
  return project;
}

/** Copy only bounded source files; the sandbox never mounts the live workspace or its sockets. */
async function snapshot(project: string, dest: string, signal?: AbortSignal) {
  let dirs = 0, files = 0, bytes = 0, entries = 0;
  const expectedRoot = await stat(project, { bigint: true });
  async function copyDir(inPath: PathLike, outPath: string, depth: number) {
    signal?.throwIfAborted();
    if (++dirs > MAX_FILES || depth > 48) throw new Error("Codegraph workspace exceeds the snapshot directory limit.");
    const dir = await open(inPath, O_DIR);
    try {
      if (depth === 0) {
        const opened = await dir.stat({ bigint: true });
        if (opened.dev !== expectedRoot.dev || opened.ino !== expectedRoot.ino) {
          throw new Error("The authorized MCP workspace changed during snapshot creation.");
        }
      }
      await mkdir(outPath, { mode: 0o700, recursive: true });
      for (const ent of await readdir(at(dir.fd), { withFileTypes: true })) {
        signal?.throwIfAborted();
        if (++entries > 50_000) throw new Error("Codegraph workspace exceeds the snapshot entry limit.");
        if (ent.name.startsWith(".") || ignored.has(ent.name) || /^(?:secrets?|credentials?)(?:\.|$)/iu.test(ent.name)) continue;
        const input = at(dir.fd, ent.name);
        const output = join(outPath, ent.name);
        if (ent.isDirectory()) { await copyDir(input, output, depth + 1); continue; }
        if (!ent.isFile() || !source.test(ent.name)) continue;
        const handle = await open(input, O_FILE);
        try {
          const before = await handle.stat();
          if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE_BYTES) continue;
          const buffer = Buffer.alloc(before.size + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length);
          const after = await handle.stat();
          if (after.nlink !== 1 || bytesRead !== before.size || after.mtimeMs !== before.mtimeMs ||
              after.ctimeMs !== before.ctimeMs || after.size !== before.size) continue;
          bytes += bytesRead;
          if (++files > MAX_FILES || bytes > MAX_BYTES) throw new Error("Codegraph workspace exceeds the snapshot size limit.");
          await writeFile(output, buffer.subarray(0, bytesRead), { mode: 0o600, flag: "wx" });
        } finally { await handle.close(); }
      }
    } finally { await dir.close(); }
  }
  await copyDir(project, dest, 0);
  await mkdir(join(dest, ".codegraph"), { mode: 0o700 });
}

async function codegraphBundle() {
  for (const dir of (process.env.PATH ?? "").split(sep === "/" ? ":" : ";").filter(isAbsolute)) {
    try {
      const shim = await realpath(join(dir, "codegraph"));
      if (!shim.endsWith("/@colbymchenry/codegraph/npm-shim.js")) continue;
      const req = createRequire(shim);
      const entry = await realpath(req.resolve(`@colbymchenry/codegraph-linux-${process.arch}/bin/codegraph`));
      const bundle = dirname(dirname(entry));
      if (basename(bundle) !== `codegraph-linux-${process.arch}`) continue;
      if (!(await stat(join(bundle, "node"))).isFile()) continue;
      return bundle;
    } catch { /* Try the next installed package location. */ }
  }
  throw new Error("Workspace-isolated Codegraph needs its installed Linux npm runtime bundle.");
}

export function isWorkspaceCodegraph(spec: McpRuntimeServerSpec) {
  const t = spec.transport;
  return process.platform === "linux" && spec.id === "codegraph" && spec.enabled !== false &&
    spec.origin.kind === "user" && t.type === "stdio" && t.command === "codegraph" &&
    Array.isArray(t.args) && t.args.length === 2 && t.args[0] === "serve" && t.args[1] === "--mcp" &&
    t.cwd === undefined && Object.keys(t.env ?? {}).length === 0;
}

export async function scopedCodegraphRoot(dataDir: string, spec: McpRuntimeServerSpec): Promise<string> {
  const transport = spec.transport;
  if (process.platform !== "linux" || spec.origin.kind !== "user" || transport.type !== "stdio" ||
      transport.command !== "codegraph" || (transport.args ?? []).join("\0") !== "serve\0--mcp" ||
      transport.cwd !== undefined || Object.keys(transport.env ?? {}).length !== 0 ||
      typeof transport.workspaceIsolation?.root !== "string") {
    throw new Error("Workspace isolation currently supports locally configured Codegraph on Linux, with no extra arguments or environment.");
  }
  return safeWorkspace(transport.workspaceIsolation.root, dataDir);
}

export async function openIsolatedCodegraph(
  dataDir: string, spec: McpRuntimeServerSpec, signal?: AbortSignal,
): Promise<McpTransport> {
  const project = await scopedCodegraphRoot(dataDir, spec);
  const bundle = await codegraphBundle();
  const data = await realpath(dataDir);
  if (within(bundle, data) || within(data, bundle) || within(project, bundle) || within(bundle, project)) {
    throw new Error("Codegraph runtime and workspace must be separate from protected data.");
  }
  const sandbox = "/usr/bin/bwrap";
  if (!(await stat(sandbox)).isFile()) throw new Error("Workspace-isolated Codegraph needs bubblewrap.");
  const stage = await mkdtemp(join(tmpdir(), "duya-codegraph-"));
  const root = join(stage, "source");
  const clean = () => rm(stage, { recursive: true, force: true });
  try {
    await snapshot(project, root, signal);
    const args = [
      "--die-with-parent", "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--clearenv",
      "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
      "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--symlink", "usr/bin", "/bin", "--dev", "/dev", "--proc", "/proc", "--size", "33554432", "--tmpfs", "/tmp",
      "--ro-bind", bundle, "/codegraph", "--ro-bind", root, project,
      // SQLite needs space for the index, WAL and transient pages during the initial scan.
      "--size", "536870912", "--tmpfs", join(project, ".codegraph"), "--chdir", project,
      "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/tmp",
      "--setenv", "CODEGRAPH_NO_DAEMON", "1", "--setenv", "CODEGRAPH_NO_DOWNLOAD", "1",
      "--", "/bin/sh", "-c",
      'set -e; run() { /codegraph/node --liftoff-only --disable-warning=ExperimentalWarning /codegraph/lib/dist/bin/codegraph.js "$@"; }; run init -y "$PWD" >&2; exec /codegraph/node --liftoff-only --disable-warning=ExperimentalWarning /codegraph/lib/dist/bin/codegraph.js serve --mcp --no-watch --path "$PWD"',
    ];
    const transport = new StdioTransport({ serverId: spec.id, config: { type: "stdio", command: sandbox, args }, resolvedEnv: {} });
    return {
      type: "stdio",
      start: (handlers, abort) => transport.start({
        ...handlers,
        onClose: reason => { void clean().catch(() => {}); handlers.onClose(/database or disk is full/i.test(transport.getStderrTail() ?? "")
          ? "CodeGraph index exceeded the 512 MiB workspace limit." : reason); },
      }, abort),
      send: (message, abort) => transport.send(message, abort),
      close: async () => { try { await transport.close(); } finally { await clean(); } },
    };
  } catch (error) { await clean(); throw error; }
}

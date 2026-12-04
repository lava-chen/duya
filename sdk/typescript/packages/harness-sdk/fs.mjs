import { randomUUID } from "node:crypto";

/**
* Wraps Kernel `/fs` invocations into a sandbox-confined `VirtualFsClient`.
*/
export function createVirtualFsClient(kernel) {
  return {
    async read(path, options = {}) {
      const res = await kernel.invoke("/fs", "read", {
        path,
        offset: options.offset ?? null,
        max_bytes: options.maxBytes ?? 262_144,
        encoding: options.encoding ?? "utf8",
      }, { idempotencyKey: null });
      const out = (res.output ?? {});
      return {
        data: typeof out.data === "string" ? out.data : "",
        encoding: typeof out.encoding === "string" ? out.encoding : "utf8",
        bytesRead: typeof out.bytes_read === "number" ? out.bytes_read : 0,
        totalSize: typeof out.total_size === "number" ? out.total_size : 0,
        eof: typeof out.eof === "boolean" ? out.eof : out.truncated === false,
        etag: typeof out.etag === "string" ? out.etag : null,
      };
    },
    async readText(path, maxBytes = 262_144) {
      try {
        const res = await this.read(path, { maxBytes, encoding: "utf8" });
        return res.data;
      }
      catch {
        return null;
      }
    },
    async write(path, data, options = {}) {
      const res = await kernel.invoke("/fs", "write", {
        path,
        data,
        encoding: options.encoding ?? "utf8",
        precondition: options.precondition ?? { mode: "any" },
        create_parents: options.createParents ?? true,
      }, { idempotencyKey: options.idempotencyKey ?? "fs-write:" + randomUUID() });
      const out = (res.output ?? {});
      return {
        etag: typeof out.etag === "string" ? out.etag : "",
        bytesWritten: typeof out.bytes_written === "number" ? out.bytes_written : 0,
      };
    },
    async readdir(path) {
      try {
        const res = await kernel.invoke("/fs", "readdir", { path, cursor: null, limit: null }, { idempotencyKey: null });
        const out = (res.output ?? {});
        if (!Array.isArray(out.entries))
          return [];
        return out.entries
          .filter((entry) => entry && typeof entry.name === "string")
          .map((entry) => ({
          name: String(entry.name),
          kind: entry.kind === "file" ||
            entry.kind === "dir" ||
            entry.kind === "symlink" ||
            entry.kind === "other"
            ? entry.kind
            : "other",
          size: typeof entry.size === "number" ? entry.size : null,
        }));
      }
      catch {
        return [];
      }
    },
    async stat(path, computeEtag = false) {
      const res = await kernel.invoke("/fs", "stat", { path, compute_etag: computeEtag }, { idempotencyKey: null });
      const out = (res.output ?? {});
      return {
        exists: Boolean(out.exists),
        kind: out.kind === "file" ||
          out.kind === "dir" ||
          out.kind === "symlink" ||
          out.kind === "other"
          ? out.kind
          : null,
        size: typeof out.size === "number" ? out.size : null,
        mtimeMs: typeof out.mtime_ms === "number" ? out.mtime_ms : null,
        etag: typeof out.etag === "string" ? out.etag : null,
      };
    },
  };
}
/**
* Wraps `kernel.listResources()` for sandbox-safe tool and capability discovery.
*/
export function createResourceDiscoveryClient(kernel) {
  return {
    list(prefix) {
      return kernel.listResources(prefix);
    },
  };
}

import { lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { connectWsClient } from "@duya-ai/client-sdk/ws";

type LocalEndpoint = () => Promise<{ wsUrl: string; token: string; localConnectorHost?: boolean }>;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const viewable = new Set([".csv",".xlsx",".xls",".ods",".pdf",".docx",".odt",".pptx",".odp",".txt",".md",".tex",
  ".png",".jpg",".jpeg",".webp",".svg",".wav",".mp3",".mp4",".webm"]);
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

/** File-manager actions accept a durable entry id, never a frontend path or executable command. */
export function desktopCodingArtifactActions(endpoint: LocalEndpoint, protocol: string, privateData: () => string,
  openPath: (path: string) => Promise<string>, reveal: (path: string) => void) {
  return async (payload: unknown) => {
    const { actorId, entryId, action } = record(payload);
    if (typeof actorId !== "string" || !/^act_[a-z0-9]{12,50}$/i.test(actorId) || typeof entryId !== "string" ||
        !entryId || entryId.length > 128 || (action !== "open" && action !== "reveal")) throw new Error("Invalid artifact action");
    const local = await endpoint();
    if (!local.localConnectorHost) throw new Error("This file is not on the local Desktop");
    const client = await connectWsClient(local.wsUrl, { token: local.token });
    try {
      const { actor } = await client.actors.get(actorId);
      const root = actor.environment?.workspace.roots[0]?.path;
      if (record(actor.metadata).protocol !== protocol || actor.parent_actor_id ||
          actor.environment?.environment.kind !== "local" || !root || !isAbsolute(root)) throw new Error("This file is not on the local Desktop");
      const { entries } = await client.actors.entries({ actor_id: actorId, limit: 2000 });
      const data = record(entries.find(e => e.actor_id === actorId && e.entry_id === entryId && e.kind === "artifacts.item")?.data);
      const path = data.path;
      if (typeof path !== "string" || !path || path.length > 1024 || /[\\:\x00-\x1f\x7f]/u.test(path) ||
          path.split("/").some(part => !part || [".","..",".git",".duya"].includes(part)) ||
          data.artifactKind !== "file" || data.artifactId !== "file:" + path) throw new Error("File is not a delivered artifact");
      const [rootReal, privateRoot] = await Promise.all([realpath(root), realpath(privateData())]);
      const file = join(rootReal, path);
      const [real, info] = await Promise.all([realpath(file), lstat(file)]);
      if (real !== file || !info.isFile() || !inside(rootReal, real) || inside(privateRoot, real)) throw new Error("Artifact is not a local workspace file");
      // The exact registered path must pass current Kernel read authorizations and deny rules.
      const checked = await client.call<{ data: string }>("workspace.artifacts.read", { actor_id: actorId, entry_id: entryId, offset: 0 });
      if (action === "reveal") { reveal(real); return; }
      const head = Buffer.from(checked.data.slice(0, 256), "base64").toString("latin1");
      if (!viewable.has(extname(real).toLowerCase()) || (info.mode & 0o111) !== 0 ||
          /^(?:MZ|\x7fELF|#!|\[Desktop Entry\])/u.test(head.trimStart())) throw new Error("Use preview or download for this file type");
      const error = await openPath(real);
      if (error) throw new Error(error);
    } finally { client.close(); }
  };
}

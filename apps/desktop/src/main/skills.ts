import { constants, fstatSync, openSync, closeSync, readdirSync, realpathSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { splitSkillDocument } from "@duya/plugin";
import { marketplaceSkillMounts } from "@duya/plugin/node";

const item = /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,127}$/u;
const key = /^(?:personal|[a-z0-9-]+\.[a-z0-9-]+)\//u;
const cap = 64 * 1024;
function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function smallText(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > cap) throw new Error("Skill file is not a bounded regular file");
    const bytes = Buffer.alloc(cap + 1);
    const n = readSyncBounded(fd, bytes);
    if (n > cap) throw new Error("Skill file is too large");
    return bytes.toString("utf8", 0, n);
  } finally { closeSync(fd); }
}
import { readSync as readSyncBoundedChunk } from "node:fs";
function readSyncBounded(fd: number, buffer: Buffer) {
  let n = 0, read = 0;
  do { read = readSyncBoundedChunk(fd, buffer, n, buffer.length - n, null); n += read; } while (read && n < buffer.length);
  return n;
}

export function desktopSkills(dataDir: string, home = homedir()) {
  const personal = join(home, ".agents", "skills");
  const settings = join(dataDir, "skill-preferences");
  const filename = join(settings, "disabled.json");
  function preferences() {
    try {
      const value: unknown = JSON.parse(smallText(filename));
      if (!Array.isArray(value) || value.length > 256 || value.some(v => typeof v !== "string" || !key.test(v) || !item.test(v.split("/")[1] ?? "") || v.split("/").length !== 2)) throw new Error("Invalid skill preferences");
      return value as string[];
    } catch (cause) { if (missing(cause)) return []; throw cause; }
  }
  async function mounts() {
    const result = await marketplaceSkillMounts(dataDir);
    try {
      if (realpathSync(personal) === join(realpathSync(home), ".agents", "skills")) {
        result.push({ virtual_path: "/agent/personal-skills", host_path: personal, mode: "read_only" });
      }
    } catch (error) { if (!missing(error)) throw error; }
    if (result.length) {
      mkdirSync(settings, { recursive: true, mode: 0o700 });
      if (realpathSync(settings) !== join(realpathSync(dataDir), "skill-preferences")) throw new Error("Invalid skill preferences directory");
      result.push({ virtual_path: "/agent/skill-preferences", host_path: settings, mode: "read_only" });
    }
    return result;
  }
  function readOwned(root: string, name: string) {
    const base = realpathSync(root);
    const expected = join(base, name, "SKILL.md");
    const actual = realpathSync(expected);
    const rel = relative(base, actual);
    if (rel !== join(name, "SKILL.md") || isAbsolute(rel)) throw new Error("Skill is outside its declared directory");
    return { path: actual, markdown: smallText(actual) };
  }
  async function resolve(id: string) {
    const parts = id.split("/");
    if (parts.length !== 2 || !key.test(id) || !item.test(parts[1]!)) throw new Error("Invalid skill ID");
    const [owner, name] = parts;
    const path = owner === "personal" ? "/agent/personal-skills" : `/agent/marketplace/${owner}/skills`;
    const mount = (await mounts()).find(m => m.virtual_path === path);
    if (!mount) throw new Error("Skill source is not available");
    return readOwned(mount.host_path, name!);
  }
  return {
    mounts,
    async list() {
      const roots = await mounts();
      const disabled = preferences();
      const source = roots.find(m => m.virtual_path === "/agent/personal-skills");
      const personalSkills = source ? readdirSync(source.host_path, { withFileTypes: true }).filter(entry => entry.isDirectory() && item.test(entry.name)).sort((a,b) => a.name.localeCompare(b.name)).slice(0, 100).flatMap(entry => {
        try {
          const { markdown } = readOwned(source.host_path, entry.name);
          if (!markdown.trim()) return [];
          const { name, description } = splitSkillDocument(markdown);
          return [{ id: `personal/${entry.name}`, name: (name || entry.name).slice(0,160), description: (description || "").slice(0,280) }];
        } catch { return []; }
      }) : [];
      return { personal: personalSkills, disabled, managedPlugins: roots.flatMap(m => {
        const match = /^\/agent\/marketplace\/([^/]+)\/skills$/u.exec(m.virtual_path);
        return match ? [match[1]!] : [];
      }) };
    },
    resolve,
    async setEnabled(id: string, enabled: boolean) {
      await resolve(id);
      const state = new Set(preferences());
      if (enabled) state.delete(id); else state.add(id);
      if (state.size > 256) throw new Error("Too many disabled skills");
      const temp = join(settings, `disabled.${randomUUID()}.tmp`);
      try {
        writeFileSync(temp, JSON.stringify([...state].sort()), { mode: 0o600, flag: "wx" });
        renameSync(temp, filename);
      } finally { rmSync(temp, { force: true }); }
    },
  };
}

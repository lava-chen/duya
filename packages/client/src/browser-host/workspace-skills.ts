import { splitSkillDocument } from "@duya/plugin";
import type { DuyaSessionClient } from "../core/index.js";

export type WorkspaceSkill = { id: string; name: string; description: string };
const skillsPaths = [".duya/skills", ".agents/skills"] as const;
const directoryEntry = /^[^/\\\0]+$/u;

export function workspaceSkillInventory(client: Pick<DuyaSessionClient, "listSessions" | "listWorkspaceFiles" | "readWorkspaceFile">) {
  return {
    async workspaces() {
      const sessions = await client.listSessions({ limit: 100 });
      const seen = new Set<string>();
      return [...sessions].sort((a, b) => b.updated_at_ms - a.updated_at_ms).flatMap(actor => {
        if (actor.parent_actor_id) return [];
        const mount = actor.mounts.find(item => item.virtual_path === "/workspace") ?? actor.mounts[0];
        const binding = actor.environment;
        const label = binding?.workspace.roots[0]?.path ?? (!binding ? mount?.host_path : undefined);
        if (!label) return [];
        const key = JSON.stringify([binding?.environment, label]);
        if (seen.has(key)) return [];
        seen.add(key);
        return [{ id: actor.actor_id, label }];
      });
    },
    async list(actorId: string) {
      const items: WorkspaceSkill[] = [];
      let examined = 0;
      const seen = new Set<string>();
      for (const skillsPath of skillsPaths) {
      let cursor: string | null = null;
      for (let page = 0; page < 4; page++) {
        const listing: Awaited<ReturnType<DuyaSessionClient["listWorkspaceFiles"]>> = await client.listWorkspaceFiles(actorId, skillsPath, cursor ?? undefined).catch(error => {
          if (missing(error)) return { entries: [], next_cursor: null };
          throw error;
        });
        for (const entry of listing.entries) {
          if (entry.kind !== "dir" || !directoryEntry.test(entry.name) || [".", ".."].includes(entry.name)) continue;
          if (examined++ === 100) return items;
          const path = `${skillsPath}/${entry.name}/SKILL.md`;
          const raw = await client.readWorkspaceFile(actorId, path).catch(error => {
            if (missing(error)) return "";
            throw error;
          });
          const meta = skillMetadata(raw, entry.name);
          if (raw.trim() && !seen.has(meta.name)) {
            seen.add(meta.name);
            items.push({ id: path, ...meta });
          }
        }
        if (!listing.next_cursor || listing.next_cursor === cursor) break;
        cursor = listing.next_cursor;
      }
      }
      return items;
    },
    read(actorId: string, path: string) {
      const [prefix, directory, name, file, ...extra] = path.split("/");
      if (!skillsPaths.some(base => base === `${prefix}/${directory}`) || extra.length || file !== "SKILL.md" ||
          !name || !directoryEntry.test(name) || [".", ".."].includes(name)) throw new Error("Invalid workspace skill");
      return client.readWorkspaceFile(actorId, path);
    },
  };
}

function missing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: string; message?: string };
  return value.code?.toLowerCase() === "driver_error" && /no such file or directory|not a directory/i.test(value.message ?? "");
}

export function skillMetadata(raw: string, fallback: string) {
  const { name, description, body } = splitSkillDocument(raw);
  return {
    name: (name || fallback).slice(0, 160),
    description: (description ?? (body === raw ? body.slice(0,8192).split(/\r?\n/u).find(line => line.trim() && !line.startsWith("#")) : "") ?? "").trim().slice(0, 280),
  };
}

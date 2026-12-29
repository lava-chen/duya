import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectClient } from "@duya-ai/client-sdk";
import type { desktopModelCatalog } from "@duya/client/host";

const idPattern = /^[\w.:-]{1,128}$/u;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function cleanTitle(text: string, limit = 96) {
  const chars = Array.from(text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/gu, " ").trim());
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
}

export function generatedTitle(response: string | undefined) {
  if (!response || response.length > 1024) return;
  try {
    const { title } = object(JSON.parse(response.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, "$1")));
    if (typeof title === "string") return cleanTitle(title, 36) || undefined;
  } catch { /* Keep the local fallback on malformed output. */ }
}

function titleExcerpt(text: string) {
  let length = 0;
  let end = 0;
  for (const char of text) {
    length += Buffer.byteLength(char);
    if (length > 640) break;
    end += char.length;
  }
  return text.slice(0, end);
}

export function firstTitleInput(entries: readonly { kind: string; data: unknown }[]) {
  for (const entry of entries) {
    if (entry.kind !== "conversation.user_msg") continue;
    const data = object(entry.data);
    if (data.isSteer || data.senderKind && data.senderKind !== "client" || !Array.isArray(data.content)) continue;
    const parts = data.content.map(object);
    const text = parts.find(part => part.type === "text" && typeof part.text === "string" && part.text.trim())?.text;
    if (typeof text === "string") return titleExcerpt(text.trim());
  }
}

type Title = { title: string; source: "preview" | "generated" | "manual" };
export function desktopCodingTitles(options: {
  dataDir: () => string;
  socket: () => string;
  protocol: string;
  catalog: () => Pick<ReturnType<typeof desktopModelCatalog>, "titleModelOptions" | "generateTitle">;
  connect?: typeof connectClient;
}) {
  const pending = new Map<string, AbortController>();
  // Validated by lstatSync security invariants + (mtimeMs, size) so unchanged title files avoid open/read/parse.
  const titleCache = new Map<string, { mtimeMs: number; size: number; title?: string }>();
  const directory = () => {
    const dir = join(options.dataDir(), "coding-titles");
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
      throw new Error("Title storage must be private.");
    return dir;
  };
  const fileIn = (dir: string, id: string) => join(dir, createHash("sha256").update(id).digest("hex") + ".json");
  const file = (id: string) => fileIn(directory(), id);
  const preference = () => join(directory(), "settings.json");
  function read(path: string) {
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw new Error("Invalid title storage.");
      return object(JSON.parse(readFileSync(fd, "utf8")));
    } finally { closeSync(fd); }
  }
  function write(path: string, value: Title | { choice: string }) {
    const temp = path + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      renameSync(temp, path);
      titleCache.delete(path);
    } finally { rmSync(temp, { force: true }); }
  }
  const choice = () => {
    const value = read(preference()).choice;
    return typeof value === "string" ? value : "auto";
  };
  const titleOf = (path: string) => {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) {
      titleCache.delete(path);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      titleCache.delete(path);
      throw new Error("Invalid title storage.");
    }
    const cached = titleCache.get(path);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.title;
    let saved: unknown;
    try { saved = read(path).title; }
    catch (error) { titleCache.delete(path); throw error; }
    const title = typeof saved === "string" ? saved : undefined;
    titleCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, title });
    return title;
  };
  const checkId = (value: unknown) => {
    if (typeof value !== "string" || !idPattern.test(value)) throw new Error("Invalid session ID.");
    return value;
  };
  async function inSession<T>(id: string, run: (client: Awaited<ReturnType<typeof connectClient>>) => Promise<T>, first = false) {
    const client = await (options.connect ?? connectClient)(options.socket());
    try {
      const { actor } = await client.actors.get(id);
      if (object(actor.metadata).protocol !== options.protocol || actor.parent_actor_id ||
        (first && (actor.fork_source || object(actor.metadata).title))) return;
      return await run(client);
    } finally { client.close(); }
  }

  return async (operation: string, payload: unknown) => {
    if (operation === "coding-title-settings") return { choice: choice(), models: await options.catalog().titleModelOptions() };
    if (operation === "coding-title-settings-save") {
      if (typeof payload !== "string" || payload.length > 2048) throw new Error("Invalid title model.");
      if (payload !== "auto" && payload !== "off" &&
        !(await options.catalog().titleModelOptions()).some(model => model.id === payload)) throw new Error("Title model is unavailable.");
      write(preference(), { choice: payload });
      for (const controller of pending.values()) controller.abort();
      return;
    }
    if (operation === "coding-title-list") {
      if (!Array.isArray(payload) || payload.length > 256) throw new Error("Invalid session list.");
      if (payload.length === 0) return {};
      const dir = directory();
      return Object.fromEntries(payload.flatMap(value => {
        const id = checkId(value);
        const title = titleOf(fileIn(dir, id));
        return title ? [[id, title]] : [];
      }));
    }
    const args = object(payload);
    const id = checkId(args.id);
    const path = file(id);
    if (operation === "coding-title-rename") {
      const title = typeof args.title === "string" && args.title.length <= 512 ? cleanTitle(args.title) : "";
      if (!title) throw new Error("Enter a session title.");
      return inSession(id, async () => {
        write(path, { source: "manual", title });
        pending.get(id)?.abort();
        return title;
      });
    }
    if (operation !== "coding-title-generate") throw new Error("Unknown session title operation.");
    if (titleOf(path) || pending.has(id) || pending.size >= 8) return titleOf(path);
    const controller = new AbortController();
    pending.set(id, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(14_000)]);
    try {
      const input = await inSession(id, async client => {
        for (let attempt = 0; attempt < 12; attempt++) {
          signal.throwIfAborted();
          const page = await client.actors.entries({ actor_id: id, after_seq: 0, limit: 24 });
          const text = firstTitleInput(page.entries);
          if (text || page.entries.length >= 24) return text;
          await delay(250, undefined, { signal });
        }
      }, true);
      if (!input || titleOf(path)) return titleOf(path);
      const preview = cleanTitle(input.split(/\r?\n/u, 1)[0]!.replace(/^\s*[>#]+\s*/u, ""), 60);
      if (!preview) return;
      // Persist the fallback before spending any provider quota: retries never regenerate.
      write(path, { source: "preview", title: preview });
      const model = choice();
      if (model !== "off") {
        const title = generatedTitle(await options.catalog().generateTitle(model, input, signal));
        if (title && !signal.aborted && choice() === model && read(path).source === "preview")
          write(path, { source: "generated", title });
      }
    } catch { /* Title generation must not interrupt the conversation. */ }
    finally { pending.delete(id); }
    return titleOf(path);
  };
}

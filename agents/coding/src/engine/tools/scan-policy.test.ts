import { describe, expect, it } from "vitest";
import { searchWorkspace } from "./grep.js";
import {
  DEFAULT_IGNORED_DIRS,
  globTargetsExtension,
  isBroadNonTextArtifact,
} from "./scan-policy.js";
import { walkWorkspaceFiles } from "./workspace-walk.js";

type Entry = { name: string; kind: string };

function fsFixture(files: Record<string, string>, dirs: Record<string, Entry[][]> = {}) {
  const calls: Array<{ action: string; path: string }> = [];
  const kernel = {
    async invoke(_resource: string, action: string, args: unknown) {
      const { path } = args as { path: string };
      calls.push({ action, path });
      if (action === "readdir") {
        if (!dirs[path]) throw new Error("ENOTDIR");
        return { output: { entries: dirs[path]![0], scan_version: "v1", next_cursor: null } };
      }
      const data = files[path];
      if (data === undefined) throw new Error("Missing file");
      return {
        output: {
          kind: "text_page",
          mode: "byte",
          version: "v1",
          eof: true,
          data,
          scanned_bytes: Buffer.byteLength(data),
          offset: 0,
          encoding: "utf8",
        },
      };
    },
  } as unknown as Parameters<typeof searchWorkspace>[0];
  return { kernel, calls };
}

const file = (name: string): Entry => ({ name, kind: "file" });
const dir = (name: string): Entry => ({ name, kind: "dir" });

describe("scan policy", () => {
  it("includes existing and expanded default ignored directories", () => {
    const expected = [
      ".git", "node_modules", "dist", "target", ".next",
      ".worktrees", ".pnpm-store", ".venv", "venv", "build_env",
      "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
      ".tox", ".nox", ".gradle", ".cache", "build", "out", "coverage",
    ];
    for (const name of expected) {
      expect(DEFAULT_IGNORED_DIRS.has(name), name).toBe(true);
    }
  });

  it("identifies broad non-text artifact extensions case-insensitively", () => {
    const artifacts = [
      "logo.png", "PHOTO.JPG", "banner.jpeg", "anim.gif", "hero.webp", "icon.bmp", "fav.ico",
      "track.mp3", "sound.wav", "clip.mp4", "video.mov", "movie.mkv", "stream.webm",
      "bundle.zip", "src.tar", "archive.tar.gz", "pkg.tgz", "data.7z", "old.rar",
      "app.exe", "lib.dll", "mod.so", "native.dylib", "engine.wasm", "cache.pyc",
      "font.ttf", "ui.woff", "ui.woff2",
      "app.sqlite", "local.sqlite3", "store.db",
      "model.safetensors", "epoch.ckpt", "net.onnx", "weights.pt", "best.pth",
      "spec.PDF",
    ];
    for (const name of artifacts) {
      expect(isBroadNonTextArtifact(name), name).toBe(true);
    }

    const textOrOther = [
      "index.ts", "main.rs", "README", "notes.md", "config.json",
      "style.css", ".png", "trailing.", "file.txt", "script.py",
    ];
    for (const name of textOrOther) {
      expect(isBroadNonTextArtifact(name), name).toBe(false);
    }
  });

  it("recognizes glob patterns that explicitly target file extensions", () => {
    const explicit = [
      "*.png",
      "**/*.pdf",
      "*.{png,jpg}",
      "assets/logo.png",
      "src/**/*.ts",
      "*.7z",
      "*.tar.gz",
      "*.{ts,tsx}",
      "*.{png,*}",
      "assets/v1.0/logo.png",
    ];
    for (const pattern of explicit) {
      expect(globTargetsExtension(pattern), pattern).toBe(true);
    }

    const broad = [
      undefined,
      "",
      "   ",
      "*",
      "**/*",
      "src/**/*",
      "assets/**",
      "assets/",
      "*.*",
      "foo.*",
      "*.?",
      ".env",
      ".*",
      "assets/v1.0/*",
      "a/b/c",
    ];
    for (const pattern of broad) {
      expect(globTargetsExtension(pattern), String(pattern)).toBe(false);
    }
  });

  it("skips expanded ignored dirs during recursion while still traversing an explicit root", async () => {
    const f = fsFixture({}, {
      "/workspace": [[dir(".venv"), dir("__pycache__"), dir("build"), dir("coverage"), dir("src")]],
      "/workspace/src": [[file("app.ts")]],
      "/workspace/build": [[file("artifact.txt")]],
    });

    const visited: string[] = [];
    const invoke = async (action: "readdir" | "read", args: Record<string, unknown>) =>
      (await f.kernel.invoke("/fs", action, args)).output as Record<string, unknown>;

    await walkWorkspaceFiles("/workspace", invoke, {
      visit: (path) => { visited.push(path); },
      shouldStop: () => false,
      onPartial: () => {},
    });
    expect(visited).toEqual(["/workspace/src/app.ts"]);
    expect(f.calls.map((c) => c.path)).toEqual(["/workspace", "/workspace/src"]);

    visited.length = 0;
    f.calls.length = 0;
    await walkWorkspaceFiles("/workspace/build", invoke, {
      visit: (path) => { visited.push(path); },
      shouldStop: () => false,
      onPartial: () => {},
    });
    expect(visited).toEqual(["/workspace/build/artifact.txt"]);
  });

  it("skips non-text artifacts in broad grep scans but honors explicit extension globs and single-file grep", async () => {
    const f = fsFixture({
      "/workspace/notes.txt": "needle here",
      "/workspace/logo.png": "needle inside png",
      "/workspace/weights.safetensors": "needle inside model",
      "/workspace/assets/doc.pdf": "needle inside pdf",
    }, {
      "/workspace": [[file("notes.txt"), file("logo.png"), file("weights.safetensors"), dir("assets")]],
      "/workspace/assets": [[file("doc.pdf")]],
    });

    const broad = await searchWorkspace(f.kernel, { query: "needle" });
    expect(broad.matches).toEqual([{ path: "/workspace/notes.txt", line: 1, text: "needle here" }]);
    expect(f.calls.filter((c) => c.action === "read").map((c) => c.path)).toEqual(["/workspace/notes.txt"]);

    f.calls.length = 0;
    const explicitExt = await searchWorkspace(f.kernel, { query: "needle", glob: "*.png" });
    expect(explicitExt.matches).toEqual([{ path: "/workspace/logo.png", line: 1, text: "needle inside png" }]);

    f.calls.length = 0;
    const explicitFileGlob = await searchWorkspace(f.kernel, { query: "needle", glob: "assets/doc.pdf" });
    expect(explicitFileGlob.matches).toEqual([{ path: "/workspace/assets/doc.pdf", line: 1, text: "needle inside pdf" }]);

    f.calls.length = 0;
    const singleFile = await searchWorkspace(f.kernel, { path: "/workspace/logo.png", query: "needle" });
    expect(singleFile.matches).toEqual([{ path: "/workspace/logo.png", line: 1, text: "needle inside png" }]);
  });
});

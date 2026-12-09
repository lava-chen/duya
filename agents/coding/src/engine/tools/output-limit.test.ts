import { describe, expect, it } from "vitest";
import type { RuntimeHandle, ToolInvokeContext } from "../shared.js";
import type { CodingControlState } from "../../protocol.js";
import { createGrepTool } from "./grep.js";
import { applyCodingOutputLimit } from "./output-limit.js";
import { ARTIFACT_READ_PAGE_LINES, createReadTool, DEFAULT_READ_PAGE_LINES } from "./read.js";

function makeRuntime(mode: "read_only" | "read_write" = "read_write") {
  const written = new Map<string, string>();
  const rt = {
    actorId: "actor/test:1",
    mounts: [{ virtual_path: "/workspace", mode }],
    kernel: {
      actors: {
        async capabilities() {
          return [{
            resource_pattern: "/fs",
            actions: ["write"],
            policy: "allow",
            revoked_at_ms: null,
            expires_at_ms: null,
            constraints: { path_prefixes: null },
          }];
        },
      },
    },
    fs: {
      async write(path: string, data: string) {
        written.set(path, data);
      },
    },
  } as unknown as RuntimeHandle<CodingControlState>;
  return { rt, written };
}

function makeToolCtx(files: Record<string, string>, dirs: Record<string, Array<{ name: string; kind: string }>> = {}): ToolInvokeContext {
  return {
    actorId: "actor_1",
    idempotencyKey: "k_1",
    kernel: {
      async invoke(resource: string, action: string, args: Record<string, unknown>) {
        if (resource !== "/fs") throw new Error(`unexpected resource ${resource}`);
        const p = String(args.path ?? "");
        if (action === "readdir") {
          if (dirs[p]) return { call_id: "fs_dir", output: { entries: dirs[p] } };
          throw new Error("ENOTDIR");
        }
        if (action === "read") {
          if (files[p] !== undefined) {
            const text = files[p];
            const page = args.text_page as { start_line?: number; end_line?: number; max_lines: number; offset?: number } | undefined;
            if (!page) return { call_id: "fs_read", output: { data: text, etag: "e1" } };
            const lines = text.split("\n");
            const first = page.start_line ?? 1;
            const last = Math.min(lines.length, page.end_line ?? lines.length, first + page.max_lines - 1);
            const offset = page.offset ?? 0;
            return { call_id: "fs_read", output: {
              kind: "text_page", encoding: "utf8", version: "v1", offset, scanned_bytes: Buffer.byteLength(text),
              ...(page.offset === undefined ? {
                mode: "line", data: lines.slice(first - 1, last).join("\n"), start_line: first, end_line: last,
                eof: last === lines.length, ...(last < lines.length
                  ? { next_cursor: `line:${last+1}` } : { total_lines: lines.length }),
              } : { mode: "byte", data: text.slice(offset), eof: true }),
            } };
          }
          throw new Error("ENOENT");
        }
        throw new Error(`unexpected action ${action}`);
      },
    },
  } as unknown as ToolInvokeContext;
}

describe("applyCodingOutputLimit (L0.5 admission)", () => {
  it("truncates without writing in a read-only workspace", async () => {
    const { rt, written } = makeRuntime("read_only");
    const out = await applyCodingOutputLimit({
      toolCallId: "call_readonly",
      toolName: "bash",
      ok: true,
      output: Array.from({ length: 150 }, (_, i) => `line-${i}`).join("\n"),
    }, rt);
    expect(out.offloadedPath).toBeUndefined();
    expect(written.size).toBe(0);
    expect(String(out.output)).toContain("lines omitted");
  });
  it("keeps ordinary tool artifact behavior unchanged", async () => {
    const { rt, written } = makeRuntime();
    const lines = Array.from({ length: 150 }, (_, i) => `line-${i + 1}`);
    const out = await applyCodingOutputLimit(
      {
        toolCallId: "call_001",
        toolName: "example_tool",
        ok: true,
        output: { stdout: lines.join("\n"), stderr: "", exit_code: 0 },
      },
      rt,
    );

    const obj = out.output as { stdout: string; exit_code: number };
    expect(obj.exit_code).toBe(0);
    expect(obj.stdout).toContain("line-1\n");
    expect(obj.stdout).toContain("line-25\n");
    expect(obj.stdout).toContain("80 lines omitted");
    expect(obj.stdout).toContain("line-106\n");
    expect(obj.stdout).toContain("line-150");
    expect(obj.stdout).not.toContain("line-50\n");

    expect(out.offloadedPath).toBe("/workspace/.duya/artifacts/actor_test_1/call_001.log");
    expect(written.get("/workspace/.duya/artifacts/.gitignore")).toBe("*\n");
    const artifact = written.get(out.offloadedPath!)!;
    expect(artifact).toContain("=== stdout ===");
    expect(artifact).toContain("line-50");
  });

  it("does not write shell output to the workspace and preserves terminal evidence", async () => {
    const { rt, written } = makeRuntime();
    const result = await applyCodingOutputLimit({
      toolCallId: "call_shell", toolName: "run_shell", ok: false,
      output: { job_id: "job_abc", exit_code: 17, stdout: "a".repeat(7000) + "REAL_TAIL", stderr: "ERROR_TAIL" },
    }, rt);
    expect(result.output).toMatchObject({ job_id: "job_abc", exit_code: 17, preview_truncated: true, stderr: "ERROR_TAIL" });
    expect(JSON.stringify(result.output)).toContain("REAL_TAIL");
    expect(written.size).toBe(0);
    expect(result.offloadedPath).toBeUndefined();
  });

  it("keeps terminal metadata after the turn shell preview budget is exhausted", async () => {
    const { rt, written } = makeRuntime();
    const narrowed = await applyCodingOutputLimit({
      toolCallId: "after_budget", toolName: "bash", ok: false,
      output: { job_id: "job_abc", exit_code: 17, stdout: "stdout", stderr: "stderr" },
    }, rt, {}, 0);
    expect(narrowed.output).toEqual({ job_id: "job_abc", exit_code: 17, stdout: "", stderr: "",
      preview_truncated: true, preview_budget_exhausted: true });
    expect(written.size).toBe(0);
  });

  it("does not skip unread cursor chunks when a turn budget limits polling", async () => {
    const { rt, written } = makeRuntime();
    const result = { toolCallId: "poll", toolName: "bash_status", ok: true,
      output: { page_from: 10, next_seq: 12, chunks: [
        { seq: 11, text: "a".repeat(80) }, { seq: 12, text: "b".repeat(150) },
      ] } };
    expect((await applyCodingOutputLimit(result, rt, {}, 155)).output).toMatchObject({
      next_seq: 11, chunks: [result.output.chunks[0]], preview_truncated: true,
    });
    expect((await applyCodingOutputLimit(result, rt, {}, 5)).output).toMatchObject({
      next_seq: 10, chunks: [], retry_next_turn: true,
    });
    expect(written.size).toBe(0);
  });

  it.each(["read", "read_file", "grep", "search_files", "glob"])("exempts paged %s from secondary truncation", async (toolName) => {
    const { rt, written } = makeRuntime();
    const longText = Array.from({ length: 200 }, (_, i) => `${i + 1}: const x${i} = ${i};`).join("\n");
    const result = { toolCallId: "call_r1", toolName, ok: true, output: { data: longText } };
    const out = await applyCodingOutputLimit(result, rt);
    expect(out).toBe(result);
    expect(written.size).toBe(0);
  });
});

describe("read & grep artifact inspection", () => {
  it("paginates read to 400 lines by default and caps artifact logs to 150 lines", async () => {
    const bigSource = Array.from({ length: 500 }, (_, i) => `src line ${i + 1}`).join("\n");
    const bigArtifact = Array.from({ length: 300 }, (_, i) => `log line ${i + 1}`).join("\n");
    const ctx = makeToolCtx({
      "/workspace/big.ts": bigSource,
      "/workspace/.duya/artifacts/actor_1/call_1.log": bigArtifact,
    });
    const readTool = createReadTool();

    const page1 = await readTool.execute({ path: "/workspace/big.ts" }, ctx);
    expect(page1.kind).toBe("done");
    if (page1.kind === "done") {
      const out = page1.output as { startLine: number; endLine: number; nextCursor: string; totalLines?: number; data: string };
      expect(out.startLine).toBe(1);
      expect(out.endLine).toBe(DEFAULT_READ_PAGE_LINES);
      expect(out.nextCursor).toBe(`line:${DEFAULT_READ_PAGE_LINES + 1}`);
      expect(out.totalLines).toBeUndefined();
      expect(out.data).toContain("src line 1");
      expect(out.data).toContain("src line 400");
    }

    // Even with a wide explicit range, artifact reads cap at ARTIFACT_READ_PAGE_LINES (150)
    const artPage = await readTool.execute(
      { path: "/workspace/.duya/artifacts/actor_1/call_1.log", startLine: 10, endLine: 290 },
      ctx,
    );
    if (artPage.kind === "done") {
      const out = artPage.output as { startLine: number; endLine: number; nextCursor: string };
      expect(out.startLine).toBe(10);
      expect(out.endLine).toBe(10 + ARTIFACT_READ_PAGE_LINES - 1);
      expect(out.nextCursor).toBe(`line:${10 + ARTIFACT_READ_PAGE_LINES}`);
    }

    // Explicit byte-offset read keeps raw output
    const rawRead = await readTool.execute({ path: "/workspace/big.ts", offset: 0 }, ctx);
    if (rawRead.kind === "done") {
      const out = rawRead.output as { data: string; startLine?: number };
      expect(out.startLine).toBeUndefined();
      expect(out.data.startsWith("src line 1")).toBe(true);
    }
  });

  it("greps a single artifact file path directly with line numbers", async () => {
    const logBody = ["boot ok", "connecting...", "ERR_CONN_REFUSED at db:5432", "done"].join("\n");
    const ctx = makeToolCtx({ "/workspace/.duya/artifacts/actor_1/c1.log": logBody });
    const grepTool = createGrepTool();
    const res = await grepTool.execute(
      { path: "/workspace/.duya/artifacts/actor_1/c1.log", query: "ERR_CONN_REFUSED" },
      ctx,
    );
    expect(res.kind).toBe("done");
    if (res.kind === "done") {
      expect(res.ok).toBe(true);
      const out = res.output as { matches: Array<{ path: string; line: number; text: string }> };
      expect(out.matches).toEqual([
        {
          path: "/workspace/.duya/artifacts/actor_1/c1.log",
          line: 3,
          text: "ERR_CONN_REFUSED at db:5432",
        },
      ]);
    }
  });
});

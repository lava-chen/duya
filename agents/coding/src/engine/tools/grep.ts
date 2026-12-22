import { Worker } from "node:worker_threads";
import { isCancelledError, type ToolDefinition, type ToolExecOutcome, type ToolInvokeContext } from "../shared.js";
import { grepCapability } from "./filesystem.js";

import { createWorkspaceScan, rethrowWorkspaceControl, validateWorkspaceSearchPath, walkWorkspaceFiles,
  SEARCH_PATH_DESCRIPTION, WorkspaceScanBudget, workspaceErrorCode, type WalkReason, type WorkspaceKernel, type WorkspaceWalkOptions } from "./workspace-walk.js";
import { createSearchProgress, type SearchProgress } from "./search-progress.js";
import { globTargetsExtension, isBroadNonTextArtifact } from "./scan-policy.js";
import { compileWorkspaceGlob, MAX_WORKSPACE_GLOB, normalizeWorkspaceGlob } from "./workspace-glob.js";

const MAX_MATCHES = 100;
const MAX_QUERY = 512;
const PAGE_BYTES = 24 * 1024;
const OUTPUT_BYTES = 8 * 1024;
const MAX_LINE_CHARS = 128 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_BYTES = 12 * 1024 * 1024;
const MAX_READ_CONCURRENCY = 12;
const REGEX_MS = 450;

export const GREP_DESCRIPTION =
  "Search authorized UTF-8 files by literal text (default) or regex. By default returns paths, line numbers and short snippets; use mode=files for just paths, stopping each file on its first match. An empty partial result is not evidence of absence. Follow nextStep rather than repeating the same scan. Use glob to restrict file paths before opening files; use Read for surrounding lines. Directory search skips common dependency/build directories; it does not apply .gitignore.";

export const GREP_PROPERTIES = {
  query: { type: "string", minLength: 1, maxLength: MAX_QUERY, description: "Text or a single-line JavaScript regex" },
  path: { type: "string", minLength: 1, maxLength: 1024, description: "Directory or regular file. " + SEARCH_PATH_DESCRIPTION },
  isRegex: { type: "boolean", description: "Treat query as a regular expression (default false)" },
  caseSensitive: { type: "boolean", description: "Match case (default true)" },
  glob: { type: "string", minLength: 1, maxLength: MAX_WORKSPACE_GLOB, description: "Only open files matching this case-sensitive pattern. Paths like src/**/*.ts are relative to the search directory; *.ts matches any depth. For a single-file search, this matches its name." },
  mode: { type: "string", enum: ["lines", "files"], description: "Return matching lines (default) or one path per matching file, without excerpts" },
  maxMatches: { type: "integer", minimum: 1, maximum: MAX_MATCHES, description: "Maximum matching lines or files to return (default 40); output size is also capped" },
};

type Match = { path: string; line?: number; text?: string; snippetTruncated?: true };
type Hit = [row: number, index: number, length: number];
type Reason = WalkReason | "match_limit" | "output_budget" | "file_budget" |
  "line_too_long" | "file_changed" | "regex_timeout";
type Line = { number: number; text: string };
class SearchLimit extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

// Explicit regexes run off the Actor's event loop. A pathological pattern cannot
// pin the Harness; terminate the worker on timeout or cancellation.
const REGEX_WORKER = `
const {parentPort,workerData}=require("node:worker_threads");
const re=new RegExp(workerData.query,workerData.caseSensitive?"":"i");
parentPort.on("message",({lines,limit})=>{
  const hits=[];
  for(let i=0;i<lines.length;i++) {
    const m=re.exec(lines[i]);
    if(m) hits.push([i,m.index,m[0].length]);
    if(hits.length>=limit) break;
  }
  parentPort.postMessage(hits);
});`;

function regexBatch(worker: Worker, lines: Line[], limit: number, signal?: AbortSignal): Promise<Hit[]> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.off("message", success);
      worker.off("error", fail);
    };
    const fail = (err: unknown) => { cleanup(); reject(err); };
    const success = (hits: Hit[]) => { cleanup(); resolve(hits); };
    const abort = () => fail(signal?.reason);
    const timer = setTimeout(() => fail(new SearchLimit("regex_timeout")), REGEX_MS);
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", success);
    worker.once("error", fail);
    try { worker.postMessage({ lines: lines.map(l => l.text), limit }); } catch (err) { fail(err); }
  });
}

function snippet(path: string, line: Line, index: number, length: number): Match {
  const text = line.text;
  let first = Math.max(0, index - 72);
  let last = Math.min(text.length, Math.max(index + 72, Math.min(index + length + 72, first + 260)));
  if (last === text.length) first = Math.min(first, Math.max(0, last - 260));
  if (first > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(first))) first--;
  if (last < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(last))) last++;
  const clipped = first > 0 || last < text.length;
  return {
    path, line: line.number, text: (first > 0 ? "…" : "") + text.slice(first, last) + (last < text.length ? "…" : ""),
    ...(clipped ? { snippetTruncated: true } : {}),
  };
}

export async function searchWorkspace(kernel: WorkspaceKernel, input: Record<string, unknown>, opts: WorkspaceWalkOptions & { progress?: SearchProgress } = {}) {
  const { query, isRegex, caseSensitive = true, maxMatches = 40, mode = "lines" } = input;
  if (typeof query !== "string" || !query.length || query.length > MAX_QUERY || /[\r\n\0]/.test(query)) {
    throw new Error(`query must contain 1–${MAX_QUERY} characters on one line`);
  }
  const root = validateWorkspaceSearchPath(input.path, opts.defaultRoot);
  const glob = input.glob === undefined ? undefined : normalizeWorkspaceGlob(input.glob,"glob");
  const matcher = glob === undefined ? undefined : compileWorkspaceGlob(glob);
  const skipBroadArtifacts = !globTargetsExtension(glob);
  if ((isRegex !== undefined && typeof isRegex !== "boolean") || typeof caseSensitive !== "boolean") {
    throw new Error("isRegex and caseSensitive must be booleans");
  }
  if (typeof maxMatches !== "number" || !Number.isInteger(maxMatches) || maxMatches < 1 || maxMatches > MAX_MATCHES) {
    throw new Error(`maxMatches must be an integer from 1 to ${MAX_MATCHES}`);
  }
  if (mode !== "lines" && mode !== "files") throw new Error("mode must be lines or files");
  const pathsOnly = mode === "files";
  const limitMatches: number = maxMatches;
  if (isRegex) new RegExp(query, caseSensitive ? "" : "i");
  const literal = !isRegex && !caseSensitive ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined;
  opts.signal?.throwIfAborted();
  const scope = JSON.stringify([root, glob]);
  const key = JSON.stringify([scope, query, Boolean(isRegex), caseSensitive, mode, maxMatches]);
  const { signal } = opts;
  const reasons = new Set<Reason>();
  const matches: Match[] = [];
  let resultBytes = glob === undefined ? 0 : Buffer.byteLength(JSON.stringify({glob}));
  let scannedFiles = 0, binaryFiles = 0, scannedBytes = 0;
  let worker: Worker | undefined;
  let stop = false;

  const invoke = createWorkspaceScan(kernel, opts, () => scannedBytes >= MAX_SCAN_BYTES);
  let regexQueue: Promise<unknown> = Promise.resolve();

  async function find(lines: Line[], limit: number): Promise<Hit[]> {
    if (!lines.length) return [];
    if (isRegex) {
      // Serialize access to the single Worker while keeping /fs.read batches concurrent.
      const run = regexQueue.then(() => {
        worker ??= new Worker(REGEX_WORKER, { eval: true, workerData: {query, caseSensitive}, execArgv: [] });
        return regexBatch(worker, lines, limit, signal);
      });
      regexQueue = run.then(() => undefined, () => undefined);
      return run;
    }
    const result: Hit[] = [];
    for (let i = 0; i < lines.length; i++) {
      const str = lines[i]!.text;
      const m = literal?.exec(str);
      const index = literal ? m?.index ?? -1 : str.indexOf(query as string);
      if (index >= 0) result.push([i, index, m?.[0].length ?? (query as string).length]);
      if (result.length >= limit) break;
    }
    return result;
  }

  type FileScanResult = {
    staged: Match[];
    stagedBytes: number;
    omitted?: Reason;
    reasons: Reason[];
    scannedFiles: number;
    binaryFiles: number;
    fatalError?: unknown;
    stopSearch?: boolean;
  };

  async function readAndMatchFile(path: string, direct = false): Promise<FileScanResult> {
    let cursor: string | undefined, expectedOffset = 0, version: string | undefined;
    let lineNo = 1, carry = "", oversized = false, fileScanned = 0;
    const staged: Match[] = [];
    const localReasons: Reason[] = [];
    let stagedBytes = 0, omitted: Reason | undefined;
    let localScannedFiles = 0, localBinaryFiles = 0;
    let stopSearch = false;
    try {
      do {
        if (!direct && stop) break;
        const maxBytes = Math.min(PAGE_BYTES, MAX_FILE_BYTES - fileScanned, MAX_SCAN_BYTES - scannedBytes);
        if (maxBytes < 4) throw new SearchLimit(fileScanned >= MAX_FILE_BYTES - 3 ? "file_budget" : "scan_budget");
        const page = await invoke("read", { path, text_page: {
          max_bytes: maxBytes, max_lines: 2000, ...(cursor ? { cursor, ...(version ? { version } : {}) } : { offset: 0 }),
        } });
        if (page.kind !== "text_page" || page.mode !== "byte" || typeof page.data !== "string" ||
            typeof page.eof !== "boolean" || typeof page.offset !== "number" ||
            typeof page.version !== "string" || !page.version ||
            !["utf8", "binary"].includes(String(page.encoding))) {
          throw new TypeError("This execution environment does not support the text paging contract required by Grep");
        }
        if (typeof page.scanned_bytes !== "number" || !Number.isSafeInteger(page.scanned_bytes) ||
            page.scanned_bytes < 0 || page.scanned_bytes > maxBytes + 8) {
          throw new TypeError("Invalid filesystem search scan accounting");
        }
        if (cursor && version !== page.version) throw new SearchLimit("file_changed");
        if (page.offset !== expectedOffset) throw new TypeError("File search cursor skipped or repeated bytes");
        const contentBytes = Buffer.byteLength(page.data);
        if (contentBytes > maxBytes || (page.encoding === "utf8" && !page.eof && contentBytes === 0)) {
          throw new TypeError("Invalid filesystem text page length");
        }
        expectedOffset += contentBytes;
        version = page.version;
        scannedBytes += page.scanned_bytes;
        fileScanned += page.scanned_bytes;
        if (!cursor) localScannedFiles++;
        if (page.encoding === "binary") {
          localBinaryFiles++;
          return { staged: [], stagedBytes: 0, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles };
        }

        const text = page.offset === 0 ? page.data.replace(/^\uFEFF/, "") : page.data;
        const chunks = text.split("\n");
        const lines: Line[] = [];
        const add = (part: string) => {
          if (oversized || carry.length + part.length > MAX_LINE_CHARS) {
            if (!oversized) localReasons.push("line_too_long");
            oversized = true;
            carry = "";
          } else carry += part;
        };
        const finish = (newline: boolean) => {
          if (!oversized) lines.push({number: lineNo, text: newline ? carry.replace(/\r$/, "") : carry});
          lineNo++;
          carry = "";
          oversized = false;
        };
        for (let i = 0; i < chunks.length - 1; i++) { add(chunks[i]!); finish(true); }
        add(chunks.at(-1)!);
        if (page.eof && (carry.length || oversized)) finish(false);

        const remainingNeed = pathsOnly ? 1 : limitMatches - staged.length + 1;
        for (const [row, index, length] of await find(lines, remainingNeed)) {
          if (staged.length >= limitMatches) { omitted = "match_limit"; break; }
          const match = pathsOnly ? {path} : snippet(path, lines[row]!, index, length);
          const bytes = Buffer.byteLength(JSON.stringify(match)) + 1;
          if (stagedBytes + bytes > OUTPUT_BYTES - 512) { omitted = "output_budget"; break; }
          staged.push(match);
          stagedBytes += bytes;
        }
        if (omitted || page.eof || (pathsOnly && staged.length > 0)) break;
        if (typeof page.next_cursor !== "string" || !page.next_cursor || page.next_cursor === cursor) {
          throw new TypeError("Incomplete filesystem text page without an advancing cursor");
        }
        cursor = page.next_cursor;
      } while (true);
    } catch (err) {
      try {
        rethrowWorkspaceControl(err, signal);
      } catch (controlErr) {
        return { staged: [], stagedBytes: 0, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles, fatalError: controlErr };
      }
      if (err instanceof TypeError) {
        return { staged: [], stagedBytes: 0, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles, fatalError: err };
      }
      if (err instanceof WorkspaceScanBudget) { localReasons.push("scan_budget"); stopSearch = true; }
      else if (err instanceof SearchLimit) {
        localReasons.push(err.reason);
        if (err.reason === "scan_budget" || err.reason === "regex_timeout") stopSearch = true;
        if (err.reason === "file_changed") {
          return { staged: [], stagedBytes: 0, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles };
        }
      } else if (direct) {
        return { staged: [], stagedBytes: 0, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles, fatalError: err };
      } else {
        localReasons.push(workspaceErrorCode(err) === "VERSION_CONFLICT" || (err instanceof Error && /file changed/i.test(err.message)) ? "file_changed" : "unreadable");
        return { staged: [], stagedBytes: 0, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles }; // Do not publish staged data from an inconsistent/revoked file.
      }
    }
    return { staged, stagedBytes, omitted, reasons: localReasons, scannedFiles: localScannedFiles, binaryFiles: localBinaryFiles, stopSearch };
  }

  function commitFileResult(res: FileScanResult) {
    if (res.fatalError !== undefined) throw res.fatalError;
    if (stop) return;
    scannedFiles += res.scannedFiles;
    binaryFiles += res.binaryFiles;
    for (const r of res.reasons) reasons.add(r);
    if (res.stopSearch) stop = true;
    for (const match of res.staged) {
      if (matches.length >= limitMatches) { reasons.add("match_limit"); stop = true; return; }
      const bytes = Buffer.byteLength(JSON.stringify(match)) + 1;
      if (resultBytes + bytes > OUTPUT_BYTES - 512) { reasons.add("output_budget"); stop = true; return; }
      matches.push(match);
      resultBytes += bytes;
    }
    if (res.omitted) { reasons.add(res.omitted); stop = true; }
  }

  type QueuedFile = { promise: Promise<FileScanResult>; settled: boolean; result?: FileScanResult };
  const queuedFiles: QueuedFile[] = [];
  let inFlightReads = 0;
  const readWaiters: Array<() => void> = [];
  const acquireReadSlot = async () => {
    while (inFlightReads >= MAX_READ_CONCURRENCY) {
      await new Promise<void>((resolve) => readWaiters.push(resolve));
    }
    inFlightReads++;
  };
  const releaseReadSlot = () => {
    inFlightReads--;
    const next = readWaiters.shift();
    if (next) next();
  };
  const drainSettledPrefix = () => {
    while (queuedFiles.length > 0 && queuedFiles[0]!.settled) {
      const head = queuedFiles.shift()!;
      commitFileResult(head.result!);
    }
  };
  const enqueueFile = async (path: string) => {
    drainSettledPrefix();
    if (stop) return;
    await acquireReadSlot();
    drainSettledPrefix();
    if (stop) {
      releaseReadSlot();
      return;
    }
    const entry: QueuedFile = { promise: undefined as unknown as Promise<FileScanResult>, settled: false };
    entry.promise = readAndMatchFile(path).then((res) => {
      entry.settled = true;
      entry.result = res;
      return res;
    }).finally(releaseReadSlot);
    queuedFiles.push(entry);
  };
  const flushQueuedFiles = async () => {
    while (queuedFiles.length > 0) {
      const head = queuedFiles.shift()!;
      const res = await head.promise;
      commitFileResult(res);
      if (stop) break;
    }
  };

  const admission = opts.progress ? await opts.progress.before(key, opts.signal) : undefined;
  if (admission && "skippedRepeat" in admission) return { matches: [], scannedFiles: 0, binaryFiles: 0,
    scannedBytes: 0, partial: true, truncated: true, ...admission };
  try {
    await walkWorkspaceFiles(root, invoke, {
      signal, canDescend: matcher?.canDescend, shouldStop: () => stop,
      visit: (path, _relative, name, parent) => {
        if (skipBroadArtifacts && isBroadNonTextArtifact(name)) return undefined;
        return !matcher || matcher.matches(name, parent) ? enqueueFile(path) : undefined;
      },
      onPartial: reason => { reasons.add(reason); },
      onRootError: async error => {
        if (matcher && !matcher.matches(root.slice(root.lastIndexOf("/") + 1), "")) {
          // Do not convert a denied or missing root into a successful empty result.
          if (error instanceof Error && /ENOTDIR|not a directory|\(os error 20\)/i.test(error.message)) return;
          throw error;
        }
        commitFileResult(await readAndMatchFile(root, true));
      },
    });
    await flushQueuedFiles();
    const partial = reasons.size > 0;
    const nextStep = reasons.has("regex_timeout")
      ? "Regex timed out. Try literal text or a simpler regex in a narrower directory."
      : reasons.has("line_too_long") || reasons.has("file_budget") || reasons.has("scan_budget")
        ? "Coverage is incomplete. Do not repeat this scan unchanged. Scope to the likely source directory, filter by file type (e.g. *.ts), or use glob to locate candidate files and read them."
        : "Coverage or results are incomplete. Narrow the path or glob; inspect known files with read. Do not treat zero matches as absence.";
    const scopeHint = opts.progress?.finish(key, scope, { matches, partial, reasons: [...reasons] });
    return {
      matches, scannedFiles, binaryFiles, scannedBytes, partial, truncated: partial,
      ...(pathsOnly ? {mode:"files" as const} : {}),
      ...(glob === undefined ? {} : {glob}),
      ...(partial ? { reasons: [...reasons], nextStep: scopeHint ?? nextStep } : {}),
    };
  } finally {
    await Promise.allSettled(queuedFiles.map((entry) => entry.promise));
    try { if (worker) await worker.terminate(); } finally { admission?.release(); }
  }
}

export function createGrepTool(defaultRoot = "/workspace"): ToolDefinition {
  const progress = createSearchProgress();
  return {
    capability: grepCapability,
    readOnly: true,
    definition: {
      name: "grep", description: GREP_DESCRIPTION,
      inputSchema: { type: "object", properties: GREP_PROPERTIES, required: ["query"], additionalProperties: false },
    },
    async execute(input, ctx): Promise<ToolExecOutcome> {
      try {
        const output = await searchWorkspace(ctx.kernel, input, {
          defaultRoot, progress: progress(ctx), signal: ctx.abortSignal, idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart,
        });
        return { kind: "done", ok: true, output };
      } catch (err) {
        if (isCancelledError(err) || ctx.abortSignal?.aborted) throw err;
        return { kind: "done", ok: false, output: null, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

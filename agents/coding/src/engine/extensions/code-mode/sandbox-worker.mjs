import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS, newQuickJSWASMModuleFromVariant, newVariant, RELEASE_SYNC } from "quickjs-emscripten";

const port = parentPort;
const MAX_RPC_REQUESTS = 1024;
const MAX_RPC_PENDING = 64;
const LOG_BYTES = 4096;
const LOG_ENTRIES = 20;
const { code, deadline, maxComputeMs = 5_000, memoryLimitBytes, maxResultBytes, maxSpillBytes = maxResultBytes, rpcBytes } = workerData;

const PROGRAM = `(function(runRpc, sendLog, sendDone, sendFailure, code) {
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const NativeFunction = Function;
  const toString = String;
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const rpc = async (op, args) => parse(await runRpc(op, stringify(args)));
  const tools = Object.freeze({
    search: (...args) => rpc("search", args),
    describe: (...args) => rpc("describe", args),
    call: (...args) => rpc("call", args),
    store: Object.freeze({
      get: (key) => rpc("store_get", [key]),
      set: (key, value, desc) => rpc("store_set", desc === undefined ? [key, value] : [key, value, desc]),
      list: () => rpc("store_list", []),
    }),
  });
  const console = Object.freeze({log: (...args) => {
    let line = "";
    for (let i = 0; i < args.length && line.length < 1024; i++) {
      try { line += (i ? " " : "") + slice(typeof args[i] === "string" ? args[i] : stringify(args[i]) ?? toString(args[i]), 0, 1024); } catch {}
    }
    sendLog(slice(line, 0, 1024));
  }});
  void (async () => {
    try {
      const script = NativeFunction("tools", "console", "'use strict'; return (async () => {\\n" + code + "\\n})()");
      const value = await script(tools, console);
      let json;
      try { json = stringify(value); } catch (error) {
        sendFailure(typeof error?.message === "string" && error.message.includes("out of memory") ? "memory_limit" : "invalid_result",
          "Return an explicit JSON-serializable value.", "");
        return;
      }
      if (json === undefined) { sendFailure("invalid_result", "Return an explicit JSON value.", ""); return; }
      sendDone(json);
    } catch (error) {
      let message = "Script failed.", stack = "";
      try { message = typeof error?.message === "string" ? slice(error.message, 0, 512) : slice(toString(error), 0, 512); } catch {}
      try { if (typeof error?.stack === "string") stack = slice(error.stack, 0, 1024); } catch {}
      sendFailure("script_error", message, stack);
    }
  })();
})`;

async function main() {
  const qjs = typeof __DUYA_CODE_MODE_WASM_BASE64__ === "string"
    ? await newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, {
      wasmBinary: Uint8Array.from(Buffer.from(__DUYA_CODE_MODE_WASM_BASE64__, "base64")).buffer,
    }))
    : await getQuickJS();
  const rt = qjs.newRuntime();
  const vm = rt.newContext();
  const inflight = new Map();
  let nextID = 0, result, replyHandler, logBytes = 0;
  let computeMs = 0, sliceStart = null, interruptReason = null;
  const logs = [];
  let wake;
  const done = new Promise(resolve => { wake = resolve; });
  const settle = value => {
    if (result !== undefined) return;
    result = value;
    wake();
  };
  const fail = (code, message, stack = "") => {
    // Dynamic Function inserts a line for its wrapper before the user's body (three lines in the QuickJS stack).
    const match = /<input>:(\d+)(?::\d+)?/u.exec(stack);
    const line = match && Math.max(1, Number(match[1]) - 3);
    if (interruptReason === "compute_limit") {
      code = "compute_limit";
      message = "Code Mode exceeded its CPU compute limit.";
    } else if (interruptReason === "timeout" || Date.now() >= deadline || /interrupted/i.test(message)) {
      code = "timeout";
    } else if (/out of memory/i.test(message)) {
      code = "memory_limit";
    }
    settle({ kind: "fail", code, message: message.slice(0, 512), ...(line ? { line } : {}) });
  };
  // Bound Node-side copies of data for the single isolated Worker before IPC.
  const string = (handle, maxBytes) => {
    if (vm.typeof(handle) !== "string") throw new Error("Code Mode expected a string.");
    const value = vm.getString(handle);
    if (Buffer.byteLength(value) > maxBytes) throw new Error("Code Mode message exceeds its size limit.");
    return value;
  };
  const handles = [];
  const use = handle => { handles.push(handle); return handle; };
  try {
    rt.setMemoryLimit(memoryLimitBytes);
    rt.setMaxStackSize(512 * 1024);
    rt.setInterruptHandler(() => {
      const elapsed = computeMs + (sliceStart !== null ? performance.now() - sliceStart : 0);
      if (elapsed >= maxComputeMs) {
        interruptReason = "compute_limit";
        return true;
      }
      if (Date.now() >= deadline) {
        interruptReason = "timeout";
        return true;
      }
      return false;
    });
    const measureCompute = fn => {
      sliceStart = performance.now();
      try {
        return fn();
      } finally {
        computeMs += performance.now() - sliceStart;
        sliceStart = null;
        if (interruptReason && result === undefined) {
          fail(interruptReason, interruptReason === "compute_limit"
            ? "Code Mode exceeded its CPU compute limit."
            : "Code Mode execution timed out.");
        }
      }
    };
    const getEngineFailure = error => {
      let text = "QuickJS execution failed.";
      try { const data = vm.dump(error); text = data?.message ?? text; } finally { error.dispose(); }
      fail("script_error", text);
    };
    const runJobs = () => {
      if (result !== undefined) return;
      const jobs = measureCompute(() => rt.executePendingJobs(64));
      if (jobs.error) { getEngineFailure(jobs.error); return; }
      if (jobs.value === 64 && result === undefined) setImmediate(runJobs);
    };
    const runRpc = use(vm.newFunction("runRpc", (opHandle, argsHandle) => {
      if (result !== undefined) throw new Error("Code Mode is finished.");
      if (nextID >= MAX_RPC_REQUESTS || inflight.size >= MAX_RPC_PENDING) {
        fail("rpc_limit", "Code Mode exceeded its sandbox RPC safety limit.");
        throw new Error("Code Mode exceeded its sandbox RPC safety limit.");
      }
      const op = string(opHandle, 16), json = string(argsHandle, rpcBytes);
      const id = ++nextID;
      const deferred = vm.newPromise();
      inflight.set(id, deferred);
      port.postMessage({ kind: "rpc", id, op, json });
      return deferred.handle;
    }));
    const sendLog = use(vm.newFunction("sendLog", handle => {
      if (result !== undefined) return;
      try {
        const text = string(handle, LOG_BYTES);
        const bytes = Buffer.byteLength(text);
        logs.push({ text, bytes });
        logBytes += bytes;
        while (logs.length > LOG_ENTRIES || logBytes > LOG_BYTES) logBytes -= logs.shift().bytes;
      } catch { /* logs are best effort */ }
    }));
    const sendDone = use(vm.newFunction("sendDone", handle => {
      try { settle({ kind: "done", json: string(handle, Math.max(maxResultBytes, maxSpillBytes)) }); }
      catch { fail("result_too_large", "Return a smaller JSON result."); }
    }));
    const sendFailure = use(vm.newFunction("sendFailure", (code, message, stack) => {
      try { fail(string(code, 32), string(message, 2048), string(stack, 4096)); }
      catch { fail("script_error", "Script failed."); }
    }));
    const compiled = vm.evalCode(PROGRAM, "codemode-bootstrap.js");
    if (compiled.error) getEngineFailure(compiled.error);
    else {
      const fn = use(compiled.value);
      replyHandler = message => {
        if (result !== undefined) return;
        if (message.kind === "cancel") { fail("aborted", "Code Mode was cancelled."); return; }
        if (message.kind !== "reply") return;
        const deferred = inflight.get(message.id);
        if (!deferred) return;
        inflight.delete(message.id);
        try {
          const value = message.ok ? vm.newString(message.json) : vm.newError(message.json);
          try { (message.ok ? deferred.resolve : deferred.reject)(value); }
          finally { value.dispose(); }
          runJobs();
        } catch { fail("script_error", "Could not settle a Code Mode tool result."); }
        finally { deferred.dispose(); }
      };
      port.on("message", replyHandler);
      const invoked = measureCompute(() => vm.callFunction(fn, vm.undefined, runRpc, sendLog, sendDone, sendFailure, use(vm.newString(code))));
      if (invoked.error) getEngineFailure(invoked.error);
      else invoked.value.dispose();
      runJobs();
    }
    await done;
  } finally {
    if (replyHandler) port.off("message", replyHandler);
    for (const deferred of inflight.values()) deferred.dispose();
    for (const handle of handles.reverse()) handle.dispose();
    vm.dispose();
    rt.dispose();
  }
  port.postMessage({ ...result, logs: logs.map(item => item.text) });
}

void main()
  .catch(() => port.postMessage({ kind: "fail", code: "worker_error", message: "Code Mode could not initialize or clean up its sandbox." }))
  .finally(() => port.close());

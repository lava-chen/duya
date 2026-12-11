import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { HarnessSpec } from "@duya-ai/protocol";

/** Run the bundled Coding program with the Kernel's existing isolated-command ABI. */
export function isolatedCodingSpec(bundle: Uint8Array, options: { program?: string; args?: readonly string[] } = {}): HarnessSpec {
  if (process.platform !== "linux") throw new Error("Isolated Coding requires Linux and bubblewrap");
  const program = options.program ?? process.execPath;
  if (!isAbsolute(program) || (!options.program && process.versions.electron)) {
    throw new Error("Isolated Coding requires an explicit Node executable");
  }
  const encoded = Buffer.from(bundle).toString("base64");
  // Keep each argument below Linux MAX_ARG_STRLEN and the whole invocation below ARG_MAX.
  if (!encoded || encoded.length > 1_000_000) throw new Error("Isolated Coding bundle exceeds the argument allowance");
  const chunks = encoded.match(/.{1,48000}/g)!;
  const loader = `const s=process.argv.splice(1,${chunks.length}).join('');` +
    "process.argv.splice(1,0,'coding');eval(require('node:zlib').gunzipSync(Buffer.from(s,'base64')).toString())";
  return { type: "isolated_command", program, args: ["--eval", loader, ...chunks, ...(options.args ?? [])] };
}

/** The bundle is produced with the package build and never comes from a workspace. */
export function resolveIsolatedCodingSpec(options: { program?: string; args?: readonly string[] } = {}): HarnessSpec {
  return isolatedCodingSpec(readFileSync(new URL("../dist/engine/isolated.bundle.gz", import.meta.url)), options);
}

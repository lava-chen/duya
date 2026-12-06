// @ts-check
import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { MemoryError, MemoryStore } from "../../../../../agents/dreaming/src/store.mts";

const usage = `node --experimental-strip-types apps/cli/src/commands/memory/local.mjs --db <file> --project <id> [--json] <command>
  run <synthetic-input.json>
  review <candidate-id>
  apply <candidate-id> <candidate-digest> <base-version> <revocation-epoch>
  rule set <key> <text>
  revoke source <session-id> <entry-id>
  revoke entry <entry-id>
  render
  show [version]
  rollback <version>
`;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;

/** @param {string | undefined} value */
function number(value) {
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Expected a nonnegative integer");
  return Number(value);
}

/** @param {string} path @returns {unknown} */
function readInput(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw new Error("Expected a synthetic input file no larger than 2 MiB");
  const input = readFileSync(path);
  if (input.length > MAX_INPUT_BYTES) throw new Error("Input exceeds 2 MiB");
  return JSON.parse(input.toString("utf8"));
}

/** @param {string[]} argv @param {(text: string) => void} [write] */
export function runMemoryCommand(argv, write = text => process.stdout.write(text)) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    db: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) { write(usage); return; }
  if (!values.db || !values.project) throw new Error("Both --db and --project are required. See --help.");
  const [op, ...args] = positionals;
  const valid = op === "render" && args.length === 0 || (op === "run" || op === "review" || op === "rollback") && args.length === 1 ||
    op === "apply" && args.length === 4 ||
    op === "show" && args.length <= 1 ||
    op === "rule" && args[0] === "set" && args.length === 3 ||
    op === "revoke" && (args[0] === "source" && args.length === 3 || args[0] === "entry" && args.length === 2);
  if (!valid) throw new Error("Invalid command or arguments. See --help.");
  const store = new MemoryStore(values.db, values.project);
  /** @type {object} */
  let out;
  try {
    switch (op) {
      case "run": out = store.prepare(readInput(args[0])); break;
      case "review": out = store.review(args[0]); break;
      case "apply": out = store.publish({ candidate_id: args[0], candidate_digest: args[1],
        base_version: number(args[2]), revocation_epoch: number(args[3]) }); break;
      case "rule": out = store.setRule(args[1], args[2]); break;
      case "revoke": out = args[0] === "source"
        ? store.revokeSource({ session_id: args[1], entry_id: args[2] })
        : store.revokeEntry(args[1]); break;
      case "rollback": out = store.rollback(number(args[0])); break;
      case "render": out = store.renderPublished(); break;
      case "show": out = store.show(args.length ? number(args[0]) : undefined); break;
      default: throw new Error("Unknown memory command");
    }
    // Pretty JSON remains easy to review; --json emits one record for scripts.
    write(JSON.stringify(out, null, values.json ? undefined : 2) + "\n");
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runMemoryCommand(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof MemoryError ? error.code : "INVALID_REQUEST";
    const message = error instanceof Error ? error.message : String(error);
    if (process.argv.includes("--json")) process.stderr.write(JSON.stringify({ code, message }) + "\n");
    else process.stderr.write(`${code}: ${message}\n`);
    process.exitCode = 1;
  }
}

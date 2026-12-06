import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MemoryError, MemoryStore } from "@duya/agent-dreaming/store";
import { connectClient } from "@duya/client-sdk";
import { faultPoint, runDreaming } from "./dispatch.js";

const usage = `duya memory --db <sqlite-file> --project <id> [--json] <command>
  run <synthetic-input.json> [--kernel-socket <path>]
  review <candidate-id>
  apply <candidate-id> <candidate-digest> <base-version> <revocation-epoch>
  rule set <key> <text>
  revoke source <session-id> <entry-id>
  revoke entry <entry-id>
  show [version]
  rollback <version>
`;

function number(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Expected a nonnegative integer");
  return Number(value);
}

function readSynthetic(path: string): unknown {
  const bytes = readFileSync(path);
  if (bytes.length > 2 * 1024 * 1024) throw new Error("Synthetic input exceeds 2 MiB");
  return JSON.parse(bytes.toString("utf8"));
}

export async function runMemoryCommand(argv: string[], dataDir: string): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    db: { type: "string" }, project: { type: "string" }, json: { type: "boolean" },
    help: { type: "boolean", short: "h" }, "kernel-socket": { type: "string" },
  } });
  if (values.help) { process.stdout.write(usage); return; }
  if (!values.db || !values.project) throw new Error("Both --db and --project are required. See duya memory --help.");
  const [op, ...args] = positionals;
  const valid = (op === "run" || op === "review" || op === "rollback") && args.length === 1 ||
    op === "apply" && args.length === 4 || op === "show" && args.length <= 1 ||
    op === "rule" && args[0] === "set" && args.length === 3 ||
    op === "revoke" && (args[0] === "source" && args.length === 3 || args[0] === "entry" && args.length === 2);
  if (!valid) throw new Error("Invalid command or arguments. See duya memory --help.");
  const db = resolve(values.db);
  const store = new MemoryStore(db, values.project);
  let out: unknown;
  try {
    switch (op) {
      case "run": {
        const socket = resolve(values["kernel-socket"] ?? process.env.DUYA_KERNEL_SOCKET ?? join(dataDir, "kernel.sock"));
        const bundle = readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/worker-bundle")), "utf8");
        out = await runDreaming(store, readSynthetic(args[0]!), () => connectClient(socket), { db, socket, bundle });
        break;
      }
      case "review": out = store.review(args[0]!); break;
      case "apply":
        out = store.publish({ candidate_id: args[0]!, candidate_digest: args[1]!,
          base_version: number(args[2]), revocation_epoch: number(args[3]) });
        faultPoint("after-commit");
        break;
      case "show": out = store.show(args.length ? number(args[0]) : undefined); break;
      case "rule": out = store.setRule(args[1]!, args[2]!); break;
      case "revoke": out = args[0] === "source" ? store.revokeSource({ session_id: args[1]!, entry_id: args[2]! }) : store.revokeEntry(args[1]!); break;
      case "rollback": out = store.rollback(number(args[0])); break;
      default: throw new Error("Unknown memory command");
    }
  } catch (error) {
    if (!values.json) throw error;
    process.stderr.write(JSON.stringify({ code: error instanceof MemoryError ? error.code : "MEMORY_REQUEST_FAILED",
      message: error instanceof Error ? error.message : String(error) }) + "\n");
    process.exitCode = 1;
    return;
  } finally { store.close(); }
  process.stdout.write(JSON.stringify(out, null, values.json ? undefined : 2) + "\n");
}

import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseAutoDreamPolicy } from "@duya/agent-dreaming/auto-policy";
import { MemoryError, MemoryStore } from "@duya/agent-dreaming/store";
import { openMemoryHierarchy, promotionFingerprint, type Promotion } from "@duya/agent-dreaming/hierarchy";
import { searchTrace } from "@duya/agent-dreaming/trace-search";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import { runReflectionActor } from "@duya/agent-dreaming/reflect-runtime";
import { MEMORY_PREFIX, startMemoryProvider, type MemorySession } from "@duya/agent-dreaming/provider";
import { connectClient } from "@duya-ai/client-sdk";
import { digest, identifier } from "@duya/agent-dreaming/model";
import { redactCredentials } from "@duya/agent-dreaming/redact";
import { collectCodingEvidence } from "./coding-export.js";
import { loadHostMemoryProject, openHostMemoryStore } from "./host-project.js";
import { faultPoint, runDreaming } from "./dispatch.js";
import { dreamingPluginActive } from "../../distribution.js";

const usage = `duya memory --project <id> [--db <standalone-sqlite-file>] [--json] <command>
  init (uses owner-only host project policy and current workspace)
  render
  auto <status|enable|disable|destination|check|run>
  auto reject <candidate-id>
  run <synthetic-input.json> [--kernel-socket <path>]
  reflect <synthetic-input.json> <kernel-model-profile> [goal] [--resume-reflection <actor-id>]
  reflect --from-sessions <id1,id2,...> <kernel-model-profile> [goal] --preview
  reflect --from-sessions <id1,id2,...> <kernel-model-profile> [goal] --approve-export <manifest-digest>
  serve <operator-bindings.json> [--kernel-socket <path>]
  review <candidate-id>
  apply <candidate-id> <candidate-digest> <base-version> <revocation-epoch>
  rule set <key> <text>
  revoke source <session-id> <entry-id>
  revoke entry <entry-id>
  show [version]
  trace <synthetic-input.json> <query>
  wiki [query]
  page <topic> [offset]
  note <entry-id>
  promotion <entry-id>
  context <approved-promotions.json> [byte-budget]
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
    db: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, version: { type: "string" },
    help: { type: "boolean", short: "h" }, "kernel-socket": { type: "string" },
    "resume-reflection": { type: "string" }, "from-sessions": { type: "string" },
    preview: { type: "boolean" }, "approve-export": { type: "string" },
  } });
  if (values.help) { process.stdout.write(usage); return; }
  if (!values.project) throw new Error("--project is required. See duya memory --help.");
  const [op, ...args] = positionals;
  if(values["resume-reflection"]!==undefined&&op!=="reflect") throw new Error("--resume-reflection is only valid with reflect.");
  const fromSessions = values["from-sessions"];
  if (fromSessions !== undefined) {
    if (op !== "reflect" || values.db !== undefined || Boolean(values.preview) === Boolean(values["approve-export"]) ||
        (values.preview && values["resume-reflection"])) {
      throw new Error("Session reflection requires host project policy and either --preview or --approve-export");
    }
  } else if (values.preview || values["approve-export"] !== undefined) {
    throw new Error("Export flags require --from-sessions");
  }
  const valid = (op === "render" || op === "init" && values.db === undefined) && args.length === 0 || (op === "run" || op === "review" || op === "rollback") && args.length === 1 ||
    op === "serve" && args.length === 1 || op === "reflect" && args.length >= (fromSessions === undefined ? 2 : 1) && args.length <= (fromSessions === undefined ? 3 : 2) || op === "trace" && args.length === 2 || op === "wiki" && args.length <= 1 || op === "page" && args.length >= 1 && args.length <= 2 ||
    (op === "note" || op === "promotion") && args.length === 1 || op === "context" && args.length >= 1 && args.length <= 2 ||
    op === "apply" && args.length === 4 || op === "show" && args.length <= 1 ||
    op === "auto" && values.db === undefined && values["kernel-socket"] === undefined &&
      (args.length === 1 && ["status", "enable", "disable", "destination", "check", "run"].includes(args[0]!) ||
        args.length === 2 && args[0] === "reject") ||
    op === "rule" && args[0] === "set" && args.length === 3 ||
    op === "revoke" && (args[0] === "source" && args.length === 3 || args[0] === "entry" && args.length === 2);
  if (!valid) throw new Error("Invalid command or arguments. See duya memory --help.");
  const pluginActive = () => dreamingPluginActive(dataDir, process.cwd());
  if (["run", "reflect", "serve"].includes(op!) && !pluginActive()) {
    throw new Error("The Dreaming plugin is not enabled.");
  }
  const project = values.db === undefined ? await loadHostMemoryProject(dataDir, values.project, process.cwd(), op === "init") : undefined;
  const db = project?.database ?? resolve(values.db!);
  const store = project ? openHostMemoryStore(project) : new MemoryStore(db, values.project);
  let out: unknown;
  try {
    const version=values.version===undefined ? undefined : number(values.version);
    const hierarchy=()=>openMemoryHierarchy(store,store.projectId,version);
    switch (op) {
      case "auto": {
        const action = args[0]!;
        const authorizedProject = project!;
        const policy = authorizedProject.automatic?.policy ?? parseAutoDreamPolicy(undefined);
        if (action === "enable" || action === "disable") {
          if (action === "enable" && !policy.profile) throw new Error("Configure auto_dream.model_profile in the host policy first");
          store.autoDream.setEnabled(action === "enable", Date.now());
        }
        if (action === "reject") store.autoDream.reject(args[1]!);
        if (["destination", "check", "run"].includes(action)) {
          if (action !== "destination" && (!pluginActive() || !store.autoDream.enabled(policy))) {
            store.autoDream.checked(Date.now(), "disabled");
            out = { decision: "skip", reason: "disabled" };
            break;
          }
          const socket = resolve(dataDir, "kernel.sock");
          const { previewDreamDestination, runHostAutoDream } = await import("./auto.js");
          const client = await connectClient(socket);
          const stop = new AbortController();
          const cancel = () => stop.abort();
          process.once("SIGINT", cancel);
          process.once("SIGTERM", cancel);
          try {
            out = action === "destination" ? await previewDreamDestination(client, dataDir, authorizedProject, store) :
              await runHostAutoDream(client, dataDir, socket, authorizedProject, store, {
                run: action === "run", explicit: true, signal: stop.signal,
                pluginActive,
              });
          } finally {
            process.off("SIGINT", cancel);
            process.off("SIGTERM", cancel);
            client.close();
          }
        } else out = store.autoDream.status(Date.now(), policy);
        break;
      }
      case "init":
      case "render":
        out = store.renderPublished();
        break;
      case "serve": {
        const config:unknown=readSynthetic(args[0]!);
        if(!Array.isArray(config)||!config.length||config.length>100) throw new Error("Expected a list of operator-owned actor bindings");
        const bindings=new Map<string,MemorySession>();
        for(const row of config) {
          if(typeof row?.actor_id!=="string"||!/^[-a-zA-Z0-9_]{1,128}$/.test(row.actor_id)||bindings.has(row.actor_id)) {
            throw new Error("Invalid or duplicated actor binding");
          }
          if(row.evidence_path!==undefined&&typeof row.evidence_path!=="string") throw new Error("Invalid evidence fixture path");
          const scope=row.scope as MemoryScope|undefined;
          if(scope!==undefined && (!scope||typeof scope!=="object"||scopedStoreId(scope)!==store.projectId)) {
            throw new Error("Operator scope does not match the selected store");
          }
          const evidence=row.evidence_path===undefined?undefined:readSynthetic(row.evidence_path);
          if(evidence!==undefined) store.plan(evidence,"reflection/v1");
          const pin=row.version===undefined?undefined:number(String(row.version));
          store.show(pin);
          bindings.set(row.actor_id,{store,scope,version:pin,allowProposal:row.allow_proposal===true,
            ...(evidence===undefined?{}:{readEvidence:()=>evidence})});
        }
        const directory=mkdtempSync(join(tmpdir(),"duya-memory-provider-"));
        const providerSocket=join(directory,"provider.sock");
        let provider:Awaited<ReturnType<typeof startMemoryProvider>>|undefined;
        let client:Awaited<ReturnType<typeof connectClient>>|undefined;
        let registered=false;
        try {
          provider=await startMemoryProvider(providerSocket,bindings);
          client=await connectClient(resolve(values["kernel-socket"]??process.env.DUYA_KERNEL_SOCKET??join(dataDir,"kernel.sock")));
          await client.resources.registerProvider({prefix:MEMORY_PREFIX,endpoint:{type:"unix_socket",path:providerSocket},descriptors:provider.descriptors});
          registered=true;
          process.stdout.write(JSON.stringify({status:"ready",actors:bindings.size})+"\n");
          await new Promise<void>(done=>{
            const stop=()=>{process.off("SIGINT",stop);process.off("SIGTERM",stop);done();};
            process.once("SIGINT",stop);process.once("SIGTERM",stop);
          });
          return;
        } finally {
          if(registered) await client?.resources.unregisterProvider(MEMORY_PREFIX).catch(()=>{});
          client?.close();await provider?.close();
          rmSync(directory,{force:true,recursive:true});
        }
      }
      case "reflect": {
        const socket=resolve(values["kernel-socket"]??process.env.DUYA_KERNEL_SOCKET??join(dataDir,"kernel.sock"));
        const client=await connectClient(socket);
        try {
          let evidence: unknown;
          let approvedCodingPlan: ReturnType<MemoryStore["planCodingEvidence"]> | undefined;
          const [rawProfile, goal] = fromSessions === undefined ? args.slice(1) : args;
          const profile = identifier(rawProfile, "reflection model profile");
          let exportAuthorized: (() => boolean) | undefined;
          if (fromSessions === undefined) {
            evidence = readSynthetic(args[0]!);
          } else {
            if (goal && redactCredentials(goal).count) throw new Error("Reflection goal contains credential-like text");
            const { manualReflectionRoute } = await import("./model-route.js");
            const route = await manualReflectionRoute(client, dataDir, profile);
            exportAuthorized = () => project!.automatic?.current() === true && route.current();
            const exported = await collectCodingEvidence(client.actors, project!, store.projectId, fromSessions.split(","));
            approvedCodingPlan = store.planCodingEvidence(exported.evidence);
            if (!approvedCodingPlan.windows.length) throw new Error("No non-revoked Coding evidence to reflect");
            const sessionCount = new Set(approvedCodingPlan.windows.map(w => w.window.session_id)).size;
            const manifest = {
              project_id: values.project, model_profile: profile!, session_count: sessionCount,
              window_count: approvedCodingPlan.windows.length, redaction_count: exported.redactions,
              manifest_digest: digest([exported.digest, socket, profile, route.stamp, goal ?? null, exported.redactions, approvedCodingPlan.revocation_epoch,
                approvedCodingPlan.windows.map(w => w.window_digest)]),
            };
            if (values.preview) { out = manifest; break; }
            process.stderr.write(JSON.stringify(manifest) + "\n");
            if (values["approve-export"] !== manifest.manifest_digest) {
              throw new Error("Export changed or approval digest mismatched. Preview again before reflection.");
            }
          }
          const bundle=readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/reflect-worker-bundle")),"utf8");
          out=await runReflectionActor(client,store,evidence,{bundle,profile,goal,approvedCodingPlan,exportAuthorized,
            resumeActorId:values["resume-reflection"],onAssignedActor:id=>{process.stderr.write(`Reflection Actor: ${id}\n`);}});
        } finally {client.close();}
        break;
      }
      case "trace": out=searchTrace(store,readSynthetic(args[0]!),args[1]!); break;
      case "wiki": out=hierarchy().wiki(args[0]??""); break;
      case "page": out=hierarchy().page(args[0]!,args[1]===undefined?0:number(args[1])); break;
      case "note": out=hierarchy().get(args[0]!); break;
      case "promotion": {
        const entry=store.show(version).entries.find(e=>e.entry_id===args[0]);
        if (!entry) throw new Error("Unknown approved note");
        out={entry_id:entry.entry_id,fingerprint:promotionFingerprint(entry)};
        break;
      }
      case "context": {
        const input:unknown=readSynthetic(args[0]!);
        if (!Array.isArray(input)||input.length>100||input.some(p=>typeof p?.entry_id!=="string"||
            typeof p?.fingerprint!=="string"||!/^mem_[0-9a-f]{64}$/.test(p.entry_id)||!/^[0-9a-f]{64}$/.test(p.fingerprint))) {
          throw new Error("Expected an operator-reviewed list of promotion IDs and fingerprints");
        }
        out=hierarchy().start(input as Promotion[],args[1]===undefined?{}:{bytes:number(args[1])});
        break;
      }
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

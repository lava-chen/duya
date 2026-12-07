import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import readline from "node:readline";
import path from "node:path";
import codingPluginJson from "@duya/agent-coding/duya-plugin.json" with { type: "json" };
import { resolveCodingAgentHarness } from "@duya/agent-coding/registration";
import coordinatorPluginJson from "@duya/agent-coordinator/duya-plugin.json" with { type: "json" };
import {
  resolveCliWorkerHarness,
  resolveCoordinatorHarness,
  resolveCoordinatorWorkerHarness,
} from "@duya/agent-coordinator/registration";
import { codingPresentation } from "@duya/agent-coding/presentation";
import { sessionPort } from "@duya/client";
import { ensureLocalHost, type HarnessCommandRegistration } from "@duya/client/host";
import {
  buildContractSlotGrants,
  parsePluginManifest,
  resolveContractBindings,
  type ContractBindingPlan,
  type DiscoveredPlugin,
} from "@duya/plugin";
import {
  resolveActiveHarnessRegistrations,
  resolvePluginEntryPath,
} from "@duya/plugin/node";
import type { GrantSpec, JournalEvent, JsonValue } from "@duya-ai/protocol";
import { runTuiApp } from "../tui/app.js";

const require = createRequire(import.meta.url);

const EMPTY_CONSTRAINTS: GrantSpec["constraints"] = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: null,
};

export interface ProjectCommandOptions {
  cwd: string;
  actorId: string | null;
  prompt: string | null;
  rest: string[];
  tui?: boolean;
}

export interface ParsedProjectArgs {
  projectId: string;
  modelProfile: string;
  policyMode: "auto" | "llm" | "scripted";
  goalText: string | null;
}

export function parseProjectCommandArgs(
  rest: readonly string[],
  prompt: string | null,
  cwd: string,
): ParsedProjectArgs {
  let projectId = path.basename(cwd).replace(/[^a-zA-Z0-9._-]+/g, "-") || "project";
  let modelProfile = process.env.DUYA_MODEL_PROFILE ?? "default";
  let policyMode: "auto" | "llm" | "scripted" = "auto";
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--id" || arg === "--project") {
      const value = rest[++i];
      if (!value) throw new Error(`${arg} requires a project identifier`);
      projectId = value;
    } else if (arg === "--model") {
      const value = rest[++i];
      if (!value) throw new Error("--model requires a model profile name");
      modelProfile = value;
    } else if (arg === "--policy") {
      const value = rest[++i];
      if (value !== "auto" && value !== "llm" && value !== "scripted") {
        throw new Error("Expected --policy auto|llm|scripted");
      }
      policyMode = value;
    } else {
      positional.push(arg);
    }
  }

  const goalText = prompt ?? (positional.length > 0 ? positional.join(" ") : null);
  return { projectId, modelProfile, policyMode, goalText };
}

export function buildProjectCoordinatorGrants(
  derivedHarnesses: readonly string[],
  modelProfile: string,
  contractPlan?: ContractBindingPlan,
): GrantSpec[] {
  const baseHarnesses = [...new Set(["duya-coordinator-worker", "duya-cli-worker", ...derivedHarnesses])];
  const slotGrants = contractPlan
    ? buildContractSlotGrants(contractPlan, "builtin:duya-coordinator", {
        baseAllowedHarnesses: baseHarnesses,
      })
    : [
        {
          resource_pattern: "/actors",
          actions: ["spawn"],
          policy: "allow" as const,
          constraints: { ...EMPTY_CONSTRAINTS, allowed_harnesses: baseHarnesses },
          expires_at_ms: null,
        },
      ];
  const spawnGrant = slotGrants.find(
    (g) => g.resource_pattern === "/actors" && g.actions.includes("spawn"),
  );
  const extraServiceGrants = slotGrants.filter((g) => g !== spawnGrant);
  const modelResource = modelProfile.startsWith("/models/") ? modelProfile : `/models/${modelProfile}`;
  return [
    {
      resource_pattern: "/fs",
      actions: ["stat", "read", "readdir", "write"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: "/process",
      actions: ["run"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: modelResource,
      actions: ["complete"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    ...(spawnGrant
      ? [spawnGrant]
      : [
          {
            resource_pattern: "/actors",
            actions: ["spawn"],
            policy: "allow" as const,
            constraints: { ...EMPTY_CONSTRAINTS, allowed_harnesses: baseHarnesses },
            expires_at_ms: null,
          },
        ]),
    {
      resource_pattern: "/actors",
      actions: ["list", "wait", "cancel", "send"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: "/actors/*",
      actions: ["send", "wait", "cancel", "read_entries"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    ...extraServiceGrants,
  ];
}

export function formatCoordinatorJournalEvent(event: JournalEvent): string | null {
  const p =
    event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : {};

  switch (event.event_type) {
    case "coordinator.reply":
      return `[Coordinator] ${String(p.message ?? "")}`;
    case "coordinator.question": {
      const opts = Array.isArray(p.options) && p.options.length > 0
        ? ` (options: ${p.options.join(" | ")})`
        : "";
      return `[Question] ${String(p.question ?? "")}${opts}`;
    }
    case "coordinator.task.spawned": {
      const wt = typeof p.worktree_path === "string" ? ` [worktree: ${p.worktree_path}]` : "";
      return `[Spawned] ${String(p.task_id ?? "")} (${String(p.worker_template ?? "worker")}) -> ${String(p.child_actor_id ?? "")}${wt}`;
    }
    case "coordinator.task.progress":
      return `[Progress] ${String(p.task_id ?? "")}: ${String(p.message ?? "")}`;
    case "coordinator.task.verified": {
      const files = Array.isArray(p.changed_files) && p.changed_files.length > 0
        ? ` changed=[${p.changed_files.join(", ")}]`
        : "";
      return `[Verified] ${String(p.task_id ?? "")}: ok=${String(p.ok)} status=${String(p.next_status ?? "")}${files}`;
    }
    case "coordinator.cli_worker.awaiting_trap": {
      const args = Array.isArray(p.args) ? p.args.join(" ") : "";
      return `[Approval Required] trap=${String(p.trap_id ?? "")} task=${String(p.task_id ?? "")} cmd="${String(p.program ?? "")} ${args}" — run: /approve ${String(p.trap_id ?? "")} or /deny ${String(p.trap_id ?? "")}`;
    }
    case "coordinator.phase":
      if (p.phase === "waiting_human") {
        return "[Waiting Human] Conflict or review pending. Check coordinator/status.md or run: /resolve <task_id> <accept_existing|retry|abort> [note]";
      }
      if (p.phase === "idle") {
        return "[Project Idle] Ready for next instruction.";
      }
      return null;
    default:
      return null;
  }
}

export function parseProjectReplCommand(
  line: string,
  projectId: string,
  initialized: boolean,
): { exit?: boolean; trapAction?: { decision: "approve" | "deny"; trapId: string }; payload?: JsonValue } {
  const trimmed = line.trim();
  if (!trimmed) return {};
  if (trimmed === "/exit" || trimmed === "/quit") {
    return { exit: true };
  }
  if (trimmed.startsWith("/approve ") || trimmed.startsWith("/deny ")) {
    const [cmd, trapId] = trimmed.split(/\s+/);
    const decision = cmd === "/approve" ? "approve" : "deny";
    if (!trapId) throw new Error(`Usage: /${decision} <trap_id>`);
    return { trapAction: { decision, trapId } };
  }
  if (trimmed.startsWith("/resolve ")) {
    const parts = trimmed.slice("/resolve ".length).trim().split(/\s+/);
    const [taskId, decision, ...noteParts] = parts;
    if (!taskId || (decision !== "accept_existing" && decision !== "retry" && decision !== "abort")) {
      throw new Error("Usage: /resolve <task_id> <accept_existing|retry|abort> [note]");
    }
    return {
      payload: {
        kind: "project.resolve",
        task_id: taskId,
        decision,
        ...(noteParts.length > 0 ? { note: noteParts.join(" ") } : {}),
      },
    };
  }
  if (trimmed.startsWith("/cancel ")) {
    const taskId = trimmed.slice("/cancel ".length).trim();
    if (!taskId) throw new Error("Usage: /cancel <task_id>");
    return {
      payload: {
        kind: "project.message",
        cancel_task_ids: [taskId],
      },
    };
  }
  if (trimmed.startsWith("/diff ") || trimmed.startsWith("/apply ") || trimmed.startsWith("/cleanup ")) {
    const [cmd, taskId] = trimmed.split(/\s+/);
    const action = cmd.slice(1) as "diff" | "apply" | "cleanup";
    if (!taskId) throw new Error(`Usage: /${action} <task_id>`);
    return {
      payload: {
        kind: "project.worktree",
        task_id: taskId,
        action,
      },
    };
  }
  if (!initialized) {
    return {
      payload: {
        kind: "project.start",
        project_id: projectId,
        goal: trimmed,
        tasks: [],
      },
    };
  }
  return {
    payload: {
      kind: "project.message",
      text: trimmed,
    },
  };
}

/**
 * Runs the standalone `duya project` command.
 * Resolves Mod-style plugin dependencies via `ensureLocalHost({ plugins, harnesses })`,
 * attaches to or spawns a long-lived `duya-coordinator` Actor, and renders live Journal events
 * directly from Kernel without maintaining any local shadow state store.
 */
export async function runProjectCommand(options: ProjectCommandOptions): Promise<void> {
  const tuiRequested = Boolean(options.tui) || options.rest.includes("--tui");
  const filteredRest = options.rest.filter((arg) => arg !== "--tui");
  const parsed = parseProjectCommandArgs(filteredRest, options.prompt, options.cwd);
  const codingManifest = parsePluginManifest(codingPluginJson);
  const coordinatorManifest = parsePluginManifest(coordinatorPluginJson);
  const codingPluginDir = path.dirname(require.resolve("@duya/agent-coding/duya-plugin.json"));
  const coordinatorPluginDir = path.dirname(require.resolve("@duya/agent-coordinator/duya-plugin.json"));

  const discoveredPlugins: DiscoveredPlugin[] = [
    { pluginDir: codingPluginDir, source: "builtin", manifest: codingManifest },
    { pluginDir: coordinatorPluginDir, source: "builtin", manifest: coordinatorManifest },
  ];
  const contractResolution = resolveContractBindings({
    plugins: discoveredPlugins,
    pinnedPluginIds: [codingManifest.id, coordinatorManifest.id],
    resolveEntryPath: resolvePluginEntryPath,
  });

  const codingReg = resolveCodingAgentHarness();
  const coordinatorReg = resolveCoordinatorHarness({
    env: {
      DUYA_COORDINATOR_POLICY: parsed.policyMode,
      DUYA_MODEL_PROFILE: parsed.modelProfile,
    },
  });
  const workerReg = resolveCoordinatorWorkerHarness();
  const cliWorkerReg = resolveCliWorkerHarness();

  const resolvedHarnesses: HarnessCommandRegistration[] = resolveActiveHarnessRegistrations({
    plugins: discoveredPlugins,
    resolution: contractResolution,
    baseRegistrations: {
      [codingManifest.id]: codingReg,
      [coordinatorManifest.id]: coordinatorReg,
    },
  }).map(({ name, spec, contractSlots }) => ({
    name,
    spec,
    ...(contractSlots ? { contractSlots } : {}),
  }));

  const harnesses: HarnessCommandRegistration[] = [
    ...resolvedHarnesses,
    workerReg,
    cliWorkerReg,
  ];

  const host = await ensureLocalHost({
    harnesses,
    defaultHarnessName: codingReg.name,
  });

  try {
    let actorId = options.actorId;
    let isExisting = false;
    const coordinatorGrants = buildProjectCoordinatorGrants([], parsed.modelProfile, contractResolution.plan);

    if (!actorId) {
      const { actors } = await host.client.actors.list();
      const match = actors.find((a) => {
        if (a.status === "TERMINATED" || a.status === "FAILED") return false;
        const meta = a.metadata as Record<string, unknown> | null;
        return meta?.protocol === "duya.coordinator/v1" && meta?.project_id === parsed.projectId;
      });
      if (match) {
        actorId = match.actor_id;
        isExisting = true;
      }
    } else {
      isExisting = true;
    }

    if (!actorId) {
      const allowedHarnesses =
        coordinatorGrants.find((g) => g.resource_pattern === "/actors" && g.actions.includes("spawn"))
          ?.constraints.allowed_harnesses ?? [];
      const spawned = await host.client.actors.spawn({
        harness_spec: { type: "template", name: coordinatorReg.name },
        mounts: [{ virtual_path: "/workspace", host_path: options.cwd, mode: "read_write" }],
        grants: coordinatorGrants,
        budget: {
          max_input_tokens: null,
          max_output_tokens: null,
          max_cost_micros_usd: null,
          max_invocations: null,
          max_read_bytes: null,
          max_spawn_depth: null,
        },
        supervision: {
          on_parent_terminate: "cascade_kill",
          on_parent_cancel: "propagate_cancel",
          on_child_failure: "notify_parent",
        },
        metadata: {
          protocol: "duya.coordinator/v1",
          project_id: parsed.projectId,
          role: "project-coordinator",
        },
        correlation_id: `project:${parsed.projectId}`,
        idempotency_key: `spawn:project:${parsed.projectId}:${randomUUID()}`,
      });
      actorId = spawned.actor_id;
      if (!tuiRequested) {
        process.stdout.write(
          `Started project "${parsed.projectId}" (actor=${actorId}, allowed_harnesses=[${allowedHarnesses.join(", ")}])\n`,
        );
      }
    } else if (!tuiRequested) {
      process.stdout.write(`Resumed project "${parsed.projectId}" (actor=${actorId})\n`);
    }

    let initialized = isExisting;
    const sendPayload = async (payload: JsonValue): Promise<void> => {
      initialized = true;
      await host.client.channels.send({
        actor_id: actorId!,
        payload,
        idempotency_key: `cli:project:${parsed.projectId}:${randomUUID()}`,
        priority: "normal",
        correlation_id: `project:${parsed.projectId}`,
      });
    };

    if (tuiRequested) {
      if (parsed.goalText) {
        const cmd = parseProjectReplCommand(parsed.goalText, parsed.projectId, initialized);
        if (cmd.payload) {
          await sendPayload(cmd.payload);
        }
      }
      const presentedHost = {
        ...host,
        sessions: sessionPort(host.sessions.withPresentation(codingPresentation)),
      };
      await runTuiApp({
        host: presentedHost,
        cwd: options.cwd,
        actorId,
        grants: coordinatorGrants,
        defaultHarnessName: coordinatorReg.name,
        defaultProtocol: "duya.coordinator/v1",
        reconnectKernel: async () => {
          const nextHost = await ensureLocalHost({
            dataDir: host.dataDir,
            socketPath: host.socketPath,
            harnesses,
            defaultHarnessName: codingReg.name,
          });
          return nextHost.client;
        },
      });
      return;
    }

    let resolveTurn: (() => void) | null = null;
    let lastSettledSeq = 0;

    const watch = await host.client.journal.watch(
      { actor_id: actorId, from_seq: 0, include_children: true },
      {
        onEvent: (event) => {
          const line = formatCoordinatorJournalEvent(event);
          if (line) {
            process.stdout.write(`${line}\n`);
          }
          if (
            event.actor_id === actorId &&
            event.event_type === "coordinator.phase" &&
            event.seq > lastSettledSeq
          ) {
            const phase = (event.payload as Record<string, unknown> | null)?.phase;
            if (phase === "idle" || phase === "waiting_human") {
              lastSettledSeq = event.seq;
              if (resolveTurn) {
                const done = resolveTurn;
                resolveTurn = null;
                done();
              }
            }
          }
        },
      },
    );

    try {
      if (parsed.goalText) {
        const turnDone = new Promise<void>((res) => {
          resolveTurn = res;
        });
        const cmd = parseProjectReplCommand(parsed.goalText, parsed.projectId, initialized);
        if (cmd.payload) {
          await sendPayload(cmd.payload);
          await turnDone;
        }
        return;
      }

      process.stdout.write(
        "Interactive Project Coordinator ready. Commands: /diff <id>, /apply <id>, /cleanup <id>, /approve <trap>, /deny <trap>, /resolve <id> <accept_existing|retry|abort>, /cancel <id>, /exit.\n",
      );
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: "project> ",
      });
      rl.prompt();
      for await (const line of rl) {
        try {
          const cmd = parseProjectReplCommand(line, parsed.projectId, initialized);
          if (cmd.exit) {
            rl.close();
            break;
          }
          if (cmd.trapAction) {
            await host.client.traps.resolve({
              trap_id: cmd.trapAction.trapId,
              decision: cmd.trapAction.decision,
              payload: null,
              idempotency_key: `cli:trap:${cmd.trapAction.trapId}:${cmd.trapAction.decision}`,
            });
            process.stdout.write(
              `[Trap ${cmd.trapAction.decision === "approve" ? "Approved" : "Denied"}] ${cmd.trapAction.trapId}\n`,
            );
          } else if (cmd.payload) {
            await sendPayload(cmd.payload);
          }
        } catch (err) {
          process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        }
        rl.prompt();
      }
    } finally {
      await watch.unwatch();
    }
  } finally {
    await host.dispose();
  }
}

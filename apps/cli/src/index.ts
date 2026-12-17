#!/usr/bin/env node
import { listAutoReviews, inspectAutoReview, exportAutoPatch, discardAutoReview, bindAutoReview } from "./commands/auto-review.js";
import { safeReviewText } from "./tui/auto-review.js";
import { provisionAutoWorkspace } from "./commands/auto-workspace.js";
import path from "node:path";
import pkg from "../package.json" with { type: "json" };
import { readEnvironmentTarget } from "./environment-target.js";
import { loadSandboxConfig } from "./sandbox-config.js";
import { provisionWorktree } from "./commands/workspace.js";
import { createLocalWorkspaceBinding, sessionPort } from "@duya/client";
import { HOST_PROFILE_NOTICE, parseSecurityProfile } from "./tui/session-profile.js";
import type { HostPermissionMode } from "./distribution.js";
import { defaultDataDir, ensureLocalHost } from "@duya/client/host";
import { runAgentCommand } from "./commands/agent.js";
import { bindCliMcpInstallInteraction, runMcpCommand } from "./commands/mcp.js";
import { runKernelCommand } from "./commands/kernel.js";
import { runPluginCommand } from "./commands/plugin.js";
import { isLocalHarnessCommand, runLocalHarnessCommand } from "./commands/local-harness.js";
import { runMarketplaceCommand } from "./commands/marketplace.js";
import { createMarketplaceService, marketplaceSkillMounts } from "@duya/plugin/node";
import { withMarketplaceSkills } from "./commands/marketplace-session.js";
import { runSessionCommand } from "./commands/session.js";
import { bindCliAgentClientAction, dreamingPluginActive, formatContractDiagnostic, resolveBundledPluginDirs, resolveCliDistribution } from "./distribution.js";
import { runInteractiveMode } from "./modes/interactive.js";
import { runJsonMode } from "./modes/json.js";
import { runPrintMode } from "./modes/print.js";
import type { ThemeName } from "./tui/theme.js";

interface ParsedCli {
  command: "tui" | "run" | "session" | "sessions" | "agent" | "kernel" | "plugin" | "workspace" | "help";
  rest: string[];
  prompt: string | null;
  json: boolean;
  cwd: string;
  environment: ReturnType<typeof createLocalWorkspaceBinding>;
  startNewSession: boolean;
  actorId: string | null;
  harness: string | null;
  memoryProject: string | null;
  memoryUnavailableInHost: boolean;
  permissions: HostPermissionMode;
  inline: boolean;
  theme?: ThemeName;
}

function parseCli(argv: string[]): ParsedCli {
  const args = [...argv];
  let command: ParsedCli["command"] = "tui";
  if (args[0] && !args[0].startsWith("-")) {
    const first = args.shift()!;
    if (
      first === "tui" ||
      first === "run" ||
      first === "session" ||
      first === "sessions" ||
      first === "agent" ||
      first === "kernel" ||
      first === "plugin" ||
      first === "workspace" ||
      first === "help"
    ) {
      command = first;
    } else {
      throw new Error(`Unknown command: ${first}`);
    }
  }

  let prompt: string | null = null;
  let json = false;
  let print = false;
  let cwd = process.cwd();
  const roots: string[] = [];
  let sandboxConfig: string | undefined;
  let environmentTarget: string | undefined;
  let rawCwd: string | undefined;
  let profile: ReturnType<typeof parseSecurityProfile> | undefined;
  let actorId: string | null = null;
  let harness: string | null = null;
  let memoryProject: string | null = null;
  let permissions: HostPermissionMode = "ask";
  let inline = false;
  let theme: ThemeName | undefined;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--prompt" || a === "-p") {
      prompt = args[++i] ?? "";
    } else if (a === "--print") {
      print = true;
      if (prompt === null && args[i + 1] && !args[i + 1]!.startsWith("-")) prompt = args[++i]!;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--cwd") {
      rawCwd = args[++i];
      if (!rawCwd || rawCwd.startsWith("--")) throw new Error("--cwd requires a directory");
      cwd = path.resolve(rawCwd);
    } else if (a === "--environment") {
      const file = args[++i];
      if (!file || file.startsWith("--")) throw new Error("--environment requires a target JSON file");
      environmentTarget = path.resolve(file);
    } else if (a === "--sandbox-config") {
      const file = args[++i];
      if (!file || file.startsWith("--")) throw new Error("--sandbox-config requires a JSON file");
      sandboxConfig = path.resolve(file);
    } else if (a === "--profile") {
      profile = parseSecurityProfile(args[++i]);
    } else if (a === "--root") {
      const root = args[++i];
      if (!root || root.startsWith("--")) throw new Error("--root requires a directory");
      roots.push(root);
    } else if (a === "--harness") {
      const name = args[++i];
      if (!name?.trim() || name.startsWith("-") || harness !== null) throw new Error("Expected one --harness <registered-name>");
      harness = name;
    } else if (a === "--memory-project") {
      const id = args[++i];
      if (!id || id.startsWith("-") || memoryProject !== null) throw new Error("Expected one --memory-project <id>");
      memoryProject = id;
    } else if (a === "--actor") {
      actorId = args[++i] ?? null;
    } else if (a === "--permissions") {
      const value = args[++i];
      if (value === "ask") permissions = "ask";
      else if (value === "auto-approve" || value === "full-access" || value === "fullacess") permissions = "auto-approve";
      else throw new Error("Expected --permissions ask or --permissions auto-approve");
    } else if (a === "--yolo") {
      permissions = "auto-approve";
    } else if (a === "--inline" && command === "tui") {
      inline = true;
    } else if (a === "--theme") {
      const val = args[++i];
      if (val === "dark" || val === "light") theme = val;
    } else if (a === "--help" || a === "-h") {
      command = "help";
    } else {
      rest.push(a);
    }
  }

  if ((print || prompt !== null) && command === "tui") {
    command = "run";
  }

  const startsSession = command === "tui" || command === "run" || (command === "session" && rest[0] === "new");
  if (harness !== null && (!startsSession || actorId || memoryProject !== null)) {
    throw new Error("--harness requires a new TUI, run, or session new invocation");
  }
  const memoryUnavailableInHost = memoryProject !== null && profile === "host";
  if (memoryUnavailableInHost) memoryProject = null;
  if (memoryProject !== null && (command !== "run" || !prompt || actorId || roots.length ||
      sandboxConfig || environmentTarget || (profile !== undefined && profile !== "read_only"))) {
    throw new Error("--memory-project requires a fresh local read-only run --prompt with no extra roots, actor, or sandbox overrides.");
  }
  const startNewSession = profile !== undefined || roots.length > 0 || sandboxConfig !== undefined || environmentTarget !== undefined;
  if (startNewSession && actorId) throw new Error("Session isolation options require a new session. Remove --actor.");
  const environment = createLocalWorkspaceBinding(cwd, profile, roots.map((root) => path.resolve(root)));
  if (environmentTarget) {
    if (!rawCwd?.startsWith("/") || roots.some((root) => !root.startsWith("/"))) {
      throw new Error("--environment requires an absolute target --cwd and absolute --root paths");
    }
    environment.environment = readEnvironmentTarget(environmentTarget);
  }
  if (sandboxConfig) {
    const overrides = loadSandboxConfig(sandboxConfig, environmentTarget !== undefined);
    environment.overrides = {
      ...environment.overrides,
      ...overrides,
      deny_read: [...environment.overrides.deny_read, ...(overrides.deny_read ?? [])],
    };
  }
  return { command, rest, prompt, json, cwd, actorId, harness, memoryProject, memoryUnavailableInHost, permissions, inline, theme, environment, startNewSession };
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage:",
      "  duya [tui] [--actor <id>] [--cwd <dir>] [--theme dark|light] [--permissions ask|auto-approve] [--inline]",
      "  duya run --prompt <text> [--print|--json] [--harness <registered-name> | --actor <id>] [--cwd <dir>] [--permissions ask|auto-approve]",
      "  duya run --prompt <text> --memory-project <authorized-id> [--cwd <dir>]",
      "  duya session <list|new|show|fork|rewind|cancel> [...]",
      "  duya tui --harness <registered-name> [--cwd <dir>]",
      "  duya session new --harness <registered-name> [--cwd <dir>]",
      "  New sessions: --profile workspace|host|read_only|strict --root <directory> (repeatable)",
      "  duya agent list",
      "  duya memory <run|review|apply|show|rule|revoke|rollback> [...]",
      "  duya kernel <status|resources|model-services>",
      "  duya plugin list",
      "  duya plugin install-local <artifact-directory> --trust",
      "  duya plugin <enable|disable|uninstall> <id>",
      "  duya plugin marketplace list [query] | show <id> | install <id> <version>",
      "  duya mcp <list|add|test|enable|disable|remove> [...]",
      "  duya auto [list|review <id>|patch <id>|discard <id> CONFIRM]",
      "  duya workspace worktree <directory> [<commit-ish>] [--cwd <repository>]",
      "  New sessions also accept --sandbox-config <file.json> and --environment <target.json>",
      "  New sessions default to ask. --yolo is an alias for --permissions auto-approve.",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(`Duya ${pkg.version}\n`);
    return;
  }
  if (argv.length === 1 && argv[0] === "--help") {
    printHelp();
    return;
  }
  // Memory operations do not bootstrap the Coding runtime or its providers.
  if (argv[0] === "memory") {
    const { runMemoryCommand } = await import("./commands/memory/index.js");
    await runMemoryCommand(argv.slice(1), defaultDataDir());
    return;
  }
  // Standalone MCP commands use their own parser so command args after -- are preserved.
  if (argv[0] === "mcp") {
    await runMcpCommand(defaultDataDir(), argv.slice(1));
    return;
  }
  // Catalog operations are local host actions and do not bootstrap Agent providers.
  if (argv[0] === "plugin" && argv[1] === "marketplace") {
    if (process.env.DUYA_KERNEL_WS_URL?.trim()) {
      throw new Error("The CLI marketplace installs locally; unset DUYA_KERNEL_WS_URL to manage this installation.");
    }
    await runMarketplaceCommand(createMarketplaceService({ dataDir: defaultDataDir() }), argv.slice(2));
    return;
  }
  if (argv[0] === "plugin" && isLocalHarnessCommand(argv[1])) {
    await runLocalHarnessCommand({ dataDir: defaultDataDir(), bundledPluginDirs: resolveBundledPluginDirs() }, argv.slice(1));
    return;
  }
  if (argv[0] === "auto") {
    const [, action = "list", id, confirmation, ...extra] = argv;
    if (action === "list" && !id) {
      const reviews = await listAutoReviews();
      process.stdout.write(reviews.length ? reviews.map(r => safeReviewText(`${r.id}  ${r.base_head?.slice(0, 12) ?? "no baseline"}  ${r.repository ?? "(discard only)"}`)).join("\n") + "\n" : "No registered auto workspaces.\n");
    } else if (action === "review" && id && !confirmation) {
      const review = await inspectAutoReview(id);
      process.stdout.write(safeReviewText(review.summary + review.diff) || "No changes.\n");
    } else if (action === "patch" && id && !confirmation) {
      process.stdout.write(safeReviewText(await exportAutoPatch(id)) + "\n");
    } else if (action === "discard" && id && confirmation === "CONFIRM" && !extra.length) {
      await discardAutoReview(id);
      process.stdout.write(`Discarded ${id}.\n`);
    } else {
      throw new Error("Usage: duya auto [list|review <id>|patch <id>|discard <id> CONFIRM]. Apply from the originating TUI session.");
    }
    return;
  }
  const opts = parseCli(argv);
  if (opts.memoryUnavailableInHost) process.stderr.write("Memory is unavailable for the host security profile.\n");
  if (opts.command === "help") {
    printHelp();
    return;
  }

  if (opts.command === "workspace") {
    const [action, directory, revision, ...extra] = opts.rest;
    if (action !== "worktree" || !directory || extra.length > 0) {
      throw new Error("Usage: duya workspace worktree <directory> [<commit-ish>] [--cwd <repository>]");
    }
    process.stdout.write(await provisionWorktree(opts.cwd, directory, revision) + "\n");
    return;
  }

  if (opts.environment.profile === "host" &&
      (opts.command === "tui" || opts.command === "run" || (opts.command === "session" && opts.rest[0] === "new"))) {
    process.stderr.write(HOST_PROFILE_NOTICE + "\n");
  }
  const dataDir = defaultDataDir();
  const memory = opts.memoryProject === null ? null : await import("./commands/memory/host-project.js");
  const project = memory && opts.memoryProject !== null ? await memory.loadHostMemoryProject(dataDir, opts.memoryProject, opts.cwd) : null;
  if (project) {
    opts.cwd = project.workspace;
    opts.environment = createLocalWorkspaceBinding(project.workspace, "read_only");
  }
  const dist = await resolveCliDistribution(opts.permissions, {
    enableOptionalArgs: opts.command === "tui" ? ["mcpInstall"] : [],
    dataDir,
    cwd: opts.cwd,
  });
  const dreamingActive = () => dreamingPluginActive(dataDir, opts.cwd);
  if (project && !dreamingActive()) throw new Error("The Dreaming plugin is not enabled.");
  for (const diagnostic of dist.diagnostics) {
    process.stderr.write(`${formatContractDiagnostic(diagnostic)}\n`);
  }
  const selectedHarness = opts.harness === null ? null : dist.harnessProtocols.get(opts.harness);
  if (opts.harness !== null && (!selectedHarness || !Object.hasOwn(dist.harnessGrants, opts.harness))) {
    throw new Error(`Harness "${opts.harness}" is not active. Check duya agent list and the plugin contract diagnostics.`);
  }
  if (dist.harnesses.length === 0) {
    process.stderr.write(
      "No agent harness is installed or enabled.\n" +
      "Install a trusted Harness with `duya plugin install-local <artifact-directory> --trust`, or enable an installed Harness.\n" +
      "Run `duya plugin list` and `duya agent list` to inspect this installation.\n",
    );
  }
  let tuiNotice: ((message: string) => void) | undefined;
  let triggerDreaming: (() => void) | undefined;
  const withDreamingService = opts.command === "run" || opts.command === "tui";
  const initiallyDreamingActive = dreamingActive();
  const host = await ensureLocalHost({
    dataDir,
    harnesses: dist.harnesses,
    ...(dist.defaultHarnessName ? { defaultHarnessName: dist.defaultHarnessName } : {}),
    ...(project ? { sandbox: "enforce" as const, allowStdioMcp: false } : {}),
    ...(withDreamingService ? { infrastructure: {
      activePluginIds: initiallyDreamingActive ? ["builtin:duya-dreaming"] : [],
      factories: new Map([["builtin:duya-dreaming", async (context, signal) => {
        try {
          const { startCliDreamingService } = await import("./commands/memory/plugin-service.js");
          return await startCliDreamingService(context, { cwd: opts.cwd, signal, active: dreamingActive,
            notify: message => {
              if (opts.command === "tui") tuiNotice?.(message);
              else process.stderr.write(message + "\n");
            }, setTrigger: trigger => { triggerDreaming = trigger; } });
        } catch (error) {
          if (error instanceof AggregateError || (project && dreamingActive())) throw error;
          return { close: async () => {} };
        }
      }]]),
    } } : {}),
  });
  let activeDreaming = initiallyDreamingActive;
  const pluginMonitor = withDreamingService ? setInterval(() => {
    const active = dreamingActive();
    if (active === activeDreaming) return;
    activeDreaming = active;
    void host.reconcileInfrastructure?.(active ? ["builtin:duya-dreaming"] : []).catch(() => {
      // Retry reconciliation after transient startup or shutdown failures.
      activeDreaming = !active;
    });
  }, 1000) : undefined;
  pluginMonitor?.unref();
  const localMarketplace = !process.env.DUYA_KERNEL_WS_URL?.trim() && !project;
  const pluginSkillMounts = localMarketplace ? () => marketplaceSkillMounts(host.dataDir) : undefined;
  const presentations = new Map([...dist.agentClients].map(([protocol, client]) => [protocol, client.presentation]));
  const codecs = new Map([...dist.agentClients].map(([protocol, client]) => [protocol, client.codec]));
  const sessions = sessionPort(host.sessions.withPresentationsByProtocol(presentations));
  const presentedHost = { ...host, sessions: {
    ...sessions,
    createSession: async (input: Parameters<typeof sessions.createSession>[0]) =>
      sessions.createSession(pluginSkillMounts ? await withMarketplaceSkills(input, pluginSkillMounts) : input),
  } };
  try {
    if (opts.environment.environment.kind !== "local") {
      const health = await host.client.health();
      if (!health.capabilities?.includes("remote-environment-v1")) {
        throw new Error("Restart the shared Kernel to enable remote environments.");
      }
    }
    switch (opts.command) {
      case "sessions":
        await runSessionCommand(host, ["list"], {
          cwd: opts.cwd,
          environment: opts.environment,
          grants: dist.grants,
          harnessName: dist.defaultHarnessName,
          protocol: dist.defaultProtocol,
          traits: dist.defaultTraits,
        });
        return;
      case "session":
        await runSessionCommand(host, opts.rest, {
          cwd: opts.cwd,
          environment: opts.environment,
          grants: opts.harness === null ? dist.grants : dist.harnessGrants[opts.harness]!,
          harnessName: opts.harness ?? dist.defaultHarnessName,
          protocol: selectedHarness?.id ?? dist.defaultProtocol,
          traits: selectedHarness ? selectedHarness.traits ?? [] : dist.defaultTraits,
          pluginSkillMounts,
        });
        return;
      case "agent":
        await runAgentCommand(host, opts.rest, [...dist.harnessProtocols.keys()]);
        return;
      case "kernel":
        await runKernelCommand(host, opts.rest);
        return;
      case "plugin":
        await runPluginCommand(host, opts.rest);
        return;
      case "run": {
        const run = async (foregroundHost: typeof presentedHost) => {
          if (opts.json && opts.prompt === null) throw new Error("`duya run --json` requires `--prompt <text>`");
          const options = {
            host: foregroundHost, codecs, cwd: opts.cwd, environment: opts.environment,
            prompt: opts.prompt, actorId: opts.actorId,
            grants: opts.harness === null ? dist.grants : dist.harnessGrants[opts.harness]!,
            harnessName: opts.harness ?? dist.defaultHarnessName,
            protocol: selectedHarness?.id ?? dist.defaultProtocol,
            traits: selectedHarness ? selectedHarness.traits ?? [] : dist.defaultTraits,
          };
          // The explicit CLI opt-in applies only to a new stock Coding session.
          // Kernel grants and sandbox still cap every operation.
          const configureNewSession = !project && opts.permissions === "auto-approve" &&
            options.harnessName === "duya-coding" && options.protocol === "duya.coding/v1"
            ? async (session: import("./agent-session.js").OpenSessionHandle) => {
              if (session.protocol === "duya.coding/v1") {
                await session.send({ kind: "coding_set_permission_mode", mode: "full-pass" });
              }
            } : undefined;
          if (opts.json && opts.prompt !== null) await runJsonMode({ ...options, configureNewSession, prompt: opts.prompt });
          else await runPrintMode({ ...options, configureNewSession });
        };
        if (memory && project) await memory.withHostMemoryProject(host, presentedHost, dist, project, dreamingActive, run);
        else await run(presentedHost);
        triggerDreaming?.();
        return;
      }
      case "tui":
        await runInteractiveMode({
          startNewSession: opts.startNewSession || opts.harness !== null,
          host: presentedHost,
          cwd: opts.cwd,
          environment: opts.environment,
          actorId: opts.actorId,
          grants: opts.harness === null ? dist.grants : dist.harnessGrants[opts.harness]!,
          agentClientCommands: dist.agentClientCommands,
          runAgentClientAction: bindCliAgentClientAction(host, dist),
          runHostInteraction: registry => bindCliMcpInstallInteraction(host, registry),
          provisionAutoWorkspace: binding => provisionAutoWorkspace(binding, { dataDir: host.dataDir }),
          autoReview: bindAutoReview(host.client),
          marketplace: process.env.DUYA_KERNEL_WS_URL?.trim() ? undefined : createMarketplaceService({ dataDir: host.dataDir }),
          subscribeHostNotices: listener => {
            tuiNotice = listener;
            return () => { tuiNotice = undefined; };
          },
          theme: opts.theme,
          inline: opts.inline,
          bundledPluginDirs: dist.bundledPluginDirs,
          harnessChoices: [...dist.harnessProtocols].map(([name, protocol]) => ({
            name, protocol: protocol.id, traits: protocol.traits ?? [], grants: dist.harnessGrants[name]!,
          })),
          defaultHarnessName: opts.harness ?? dist.defaultHarnessName,
          defaultProtocol: selectedHarness?.id ?? dist.defaultProtocol,
          defaultTraits: selectedHarness ? selectedHarness.traits ?? [] : dist.defaultTraits,
          reconnectKernel: async () => {
            const nextHost = await ensureLocalHost({
              dataDir,
              socketPath: host.socketPath,
              harnesses: dist.harnesses,
              ...(dist.defaultHarnessName ? { defaultHarnessName: dist.defaultHarnessName } : {}),
              ...(project ? { sandbox: "enforce" as const, allowStdioMcp: false } : {}),
            });
            return nextHost.client;
          },
        });
        return;
    }
  } finally {
    if (pluginMonitor) clearInterval(pluginMonitor);
    await host.dispose();
  }
}

main().catch((err) => {
  process.stderr.write(
    `duya fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

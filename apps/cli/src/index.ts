#!/usr/bin/env node
import path from "node:path";
import { createLocalWorkspaceBinding } from "@duya/client";
import { HOST_PROFILE_NOTICE, parseSecurityProfile } from "./tui/session-profile.js";
import type { CodingPermissionMode } from "@duya/agent-coding/permissions";
import { defaultDataDir, ensureLocalHost } from "@duya/client/host";
import { runAgentCommand } from "./commands/agent.js";
import { runKernelCommand } from "./commands/kernel.js";
import { runPluginCommand } from "./commands/plugin.js";
import { runSessionCommand } from "./commands/session.js";
import { bindCliAgentClientAction, loadBundledAgentTuiExtension, resolveCliDistribution } from "./distribution.js";
import { runInteractiveMode } from "./modes/interactive.js";
import { runJsonMode } from "./modes/json.js";
import { runPrintMode } from "./modes/print.js";
import type { ThemeName } from "./tui/theme.js";

interface ParsedCli {
  command: "tui" | "run" | "session" | "sessions" | "agent" | "kernel" | "plugin" | "help";
  rest: string[];
  prompt: string | null;
  json: boolean;
  cwd: string;
  environment: ReturnType<typeof createLocalWorkspaceBinding>;
  startNewSession: boolean;
  actorId: string | null;
  permissions: CodingPermissionMode;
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
      first === "help"
    ) {
      command = first;
    } else {
      throw new Error(`Unknown command: ${first}`);
    }
  }

  let prompt: string | null = null;
  let json = false;
  let cwd = process.cwd();
  const roots: string[] = [];
  let profile: ReturnType<typeof parseSecurityProfile> | undefined;
  let actorId: string | null = null;
  let permissions: CodingPermissionMode = "ask";
  let inline = false;
  let theme: ThemeName | undefined;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--prompt" || a === "-p") {
      prompt = args[++i] ?? "";
    } else if (a === "--json") {
      json = true;
    } else if (a === "--cwd") {
      cwd = path.resolve(args[++i] ?? process.cwd());
    } else if (a === "--profile") {
      profile = parseSecurityProfile(args[++i]);
    } else if (a === "--root") {
      const root = args[++i];
      if (!root || root.startsWith("--")) throw new Error("--root requires a directory");
      roots.push(path.resolve(root));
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

  if (prompt !== null && command === "tui") {
    command = "run";
  }

  const startNewSession = profile !== undefined || roots.length > 0;
  if (startNewSession && actorId) throw new Error("--profile and --root require a new session. Remove --actor.");
  return { command, rest, prompt, json, cwd, actorId, permissions, inline, theme,
    environment: createLocalWorkspaceBinding(cwd, profile, roots), startNewSession };
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage:",
      "  duya [tui] [--actor <id>] [--cwd <dir>] [--theme dark|light] [--permissions ask|auto-approve] [--inline]",
      "  duya run --prompt <text> [--json] [--actor <id>] [--cwd <dir>] [--permissions ask|auto-approve]",
      "  duya session <list|new|show|fork|cancel> [...]",
      "  New sessions: --profile workspace|host|read_only|strict --root <directory> (repeatable)",
      "  duya agent list",
      "  duya kernel <status|resources>",
      "  duya plugin list",
      "  New sessions default to ask. --yolo is an alias for --permissions auto-approve.",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const opts = parseCli(process.argv.slice(2));
  if (opts.command === "help") {
    printHelp();
    return;
  }

  if (opts.environment.profile === "host" &&
      (opts.command === "tui" || opts.command === "run" || (opts.command === "session" && opts.rest[0] === "new"))) {
    process.stderr.write(HOST_PROFILE_NOTICE + "\n");
  }
  const dataDir = defaultDataDir();
  const dist = resolveCliDistribution(opts.permissions);
  const host = await ensureLocalHost({
    dataDir,
    harnesses: dist.harnesses,
    defaultHarnessName: dist.defaultHarnessName,
  });
  try {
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
          grants: dist.grants,
          harnessName: dist.defaultHarnessName,
          protocol: dist.defaultProtocol,
          traits: dist.defaultTraits,
        });
        return;
      case "agent":
        await runAgentCommand(host, opts.rest);
        return;
      case "kernel":
        await runKernelCommand(host, opts.rest);
        return;
      case "plugin":
        await runPluginCommand(host, opts.rest);
        return;
      case "run":
        if (opts.json) {
          if (opts.prompt === null) {
            throw new Error("`duya run --json` requires `--prompt <text>`");
          }
          await runJsonMode({
            host,
            cwd: opts.cwd,
            environment: opts.environment,
            prompt: opts.prompt,
            actorId: opts.actorId,
            grants: dist.grants,
            harnessName: dist.defaultHarnessName,
            protocol: dist.defaultProtocol,
            traits: dist.defaultTraits,
          });
        } else {
          await runPrintMode({
            host,
            cwd: opts.cwd,
            environment: opts.environment,
            prompt: opts.prompt,
            actorId: opts.actorId,
            grants: dist.grants,
            harnessName: dist.defaultHarnessName,
            protocol: dist.defaultProtocol,
            traits: dist.defaultTraits,
          });
        }
        return;
      case "tui":
        await runInteractiveMode({
          startNewSession: opts.startNewSession,
          host,
          cwd: opts.cwd,
          environment: opts.environment,
          actorId: opts.actorId,
          grants: dist.grants,
          agentClientCommands: dist.agentClientCommands,
          runAgentClientAction: bindCliAgentClientAction(host),
          theme: opts.theme,
          inline: opts.inline,
          bundledPluginDirs: dist.bundledPluginDirs,
          extensions: [await loadBundledAgentTuiExtension()],
          defaultHarnessName: dist.defaultHarnessName,
          defaultProtocol: dist.defaultProtocol,
          defaultTraits: dist.defaultTraits,
        });
        return;
    }
  } finally {
    await host.dispose();
  }
}

main().catch((err) => {
  process.stderr.write(
    `duya fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

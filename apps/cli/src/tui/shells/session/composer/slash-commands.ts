import {parseComposerCommand,type MentionCandidate} from "@duya/plugin/session";
import type { TuiExtensionCommand } from "@duya/tui";
import type { AgentCommandDescriptor } from "@duya/plugin";

export interface SlashMenuItem {
  readonly owner?: "agent" | "plugin";
  readonly pluginCommand?: TuiExtensionCommand;
  readonly id: string;
  readonly mention?: MentionCandidate;
  readonly description: string;
  readonly argument?: string;
  readonly required?: boolean;
  readonly aliases?: readonly string[];
  readonly value?: string;
  readonly agentCommand?: AgentCommandDescriptor;
  readonly children?: readonly SlashMenuItem[];
}

import { HOST_PROFILE_NOTICE, newSessionProfiles } from "../../../session-profile.js";

const newSessionMenu: SlashMenuItem = {
  id: "new",
  description: "Start a new session in the current workspace",
  value: "/new",
};

const newSessionProfileMenu: SlashMenuItem = {
  id: "new-profile",
  description: "Start a new session with a different isolation profile",
  children: [
    ...newSessionProfiles.map((profile) => ({
      id: profile === "read_only" ? "inspect" : profile,
      description: profile === "host"
        ? HOST_PROFILE_NOTICE
        : profile === "auto" ? "Run in a container with an isolated copy of committed HEAD"
        : profile === "dev" ? "Write in the workspace; network via approved package registries"
        : profile === "read_only" ? "Read-only inspection, no network by default" : `Start a ${profile} session`,
      value: `/new ${profile === "read_only" ? "inspect" : profile}`,
    })),
  ],
};

const catalog: readonly SlashMenuItem[] = [
  {
    id: "settings",
    description: "Open a setting to change",
    children: [
      { id: "theme", description: "Change terminal colors", children: [
        { id: "dark", description: "Use the dark palette", value: "/theme dark" },
        { id: "light", description: "Use the light palette", value: "/theme light" },
      ] },
      { id: "model", description: "Select a model or reasoning effort", children: [
        { id: "select", description: "Browse and select a model", value: "/model" },
        { id: "effort", description: "Choose model reasoning effort", children: [
          { id: "default", description: "Use the model default", value: "/model effort default" },
          { id: "low", description: "Low reasoning effort", value: "/model effort low" },
          { id: "medium", description: "Medium reasoning effort", value: "/model effort medium" },
          { id: "high", description: "High reasoning effort", value: "/model effort high" },
          { id: "xhigh", description: "Extra high reasoning effort", value: "/model effort xhigh" },
        ] },
      ] },
      { id: "login", description: "Sign in or register a model", children: [
        { id: "provider", description: "Sign in to a model provider", value: "/login" },
        { id: "register", description: "Register a model profile", value: "/login register" },
      ] },
      { id: "keybindings", description: "View keyboard shortcuts", value: "/settings" },
      { id: "inspector", description: "Change timeline display", children: [
        { id: "auto", description: "Format known protocol entries", value: "/raw off" },
        { id: "raw", description: "Show raw event records", value: "/raw on" },
      ] },
    ],
  },
  {
    id: "sessions",
    description: "Manage conversations",
    children: [
      { id: "browse", description: "Browse and switch sessions", value: "/sessions" },
      newSessionMenu,
      newSessionProfileMenu,
      { id: "fork", description: "Fork at the current checkpoint", value: "/fork" },
      { id: "switch", description: "Choose a session to switch to", value: "/sessions" },
    ],
  },
  { id: "model", aliases: ["models"], description: "Select a model or reasoning effort", children: [
    { id: "select", description: "Browse ready models", value: "/model" },
    { id: "effort", description: "Choose model reasoning effort", children: [
      { id: "default", description: "Use the model default", value: "/model effort default" },
      { id: "low", description: "Low reasoning effort", value: "/model effort low" },
      { id: "medium", description: "Medium reasoning effort", value: "/model effort medium" },
      { id: "high", description: "High reasoning effort", value: "/model effort high" },
      { id: "xhigh", description: "Extra high reasoning effort", value: "/model effort xhigh" },
    ] },
  ] },
  { id: "login", description: "Sign in or register a model", children: [
    { id: "provider", description: "Sign in to a model provider", value: "/login" },
    { id: "register", description: "Register a model profile", value: "/login register" },
  ] },
  { id: "logout", description: "Remove stored provider credentials", argument: "[<accountId>]", value: "/logout" },
  newSessionMenu,
  { id: "root", argument: "<directory>", required: true, description: "Add a workspace root for new sessions" },
  { id: "auto", argument: "[list|review|apply|patch|discard]", description: "Review isolated auto workspaces" },
  { id: "jobs", description: "Show recent Bash jobs", value: "/jobs" },
  { id: "apps", description: "List apps or change access in this chat", argument: "[name on|off]", value: "/apps" },
  { id: "marketplace", description: "Browse and install plug-ins", value: "/marketplace" },
  { id: "cancel", description: "Cancel the current turn", value: "/cancel" },
  { id: "approve", description: "Approve the pending request", value: "/approve" },
  { id: "deny", description: "Deny the pending request", value: "/deny" },
  { id: "quit", aliases: ["exit"], description: "Exit Duya", value: "/quit" },
];

const executableCommands: readonly SlashMenuItem[] = [
  { id: "sessions", description: "Browse and switch sessions" },
  { id: "settings", description: "Open settings and keybindings" },
  { id: "new", argument: "[profile]", description: "Start a new session" },
  { id: "root", argument: "<directory>", required: true, description: "Add a workspace root for new sessions" },
  { id: "switch", argument: "<session ID>", required: true, description: "Switch by session ID or prefix" },
  { id: "theme", argument: "[dark|light]", description: "Change the terminal palette" },
  { id: "raw", argument: "[on|off]", description: "Toggle raw event inspection" },
  { id: "fork", argument: "[checkpoint]", description: "Fork the current session" },
  { id: "auto", argument: "[list|review|apply|patch|discard]", description: "Review isolated auto workspaces" },
  { id: "jobs", description: "Show recent Bash jobs" },
  { id: "apps", description: "List apps or change access in this chat", argument: "[name on|off]" },
  { id: "marketplace", argument: "[query]", description: "Browse and install plug-ins" },
  { id: "answer", argument: "<reply|--dismiss>", required: true, description: "Respond to a background question" },
  { id: "cancel", description: "Cancel the current turn" },
  { id: "approve", description: "Approve the pending request" },
  { id: "deny", description: "Deny the pending request" },
  { id: "quit", aliases: ["exit"], description: "Exit Duya" },
  { id: "model", aliases: ["models"], argument: "[all|query|refresh [provider]|effort [default|low|medium|high|xhigh]]", description: "Select a model or reasoning effort" },
  { id: "login", argument: "[<providerId> [apiKey]|register [<provider:modelId> [profileId]]]", description: "Sign in or register a model profile" },
  { id: "logout", argument: "[<accountId>]", description: "Remove stored provider credentials" },
  { id: "register", argument: "[<provider:modelId> [profileId]]", description: "Register a model profile for use" },
];

function agentMenu(commands: readonly AgentCommandDescriptor[]): SlashMenuItem[] {
  const reserved = new Set([...catalog, ...executableCommands].flatMap((c) => [c.id, ...(c.aliases ?? [])]));
  return commands.filter((c) => c.name !== "effort" && !reserved.has(c.name)).map((c) => ({
    id: c.name, description: c.description, argument: c.argument, required: c.required,
    aliases: c.aliases?.filter((a) => !reserved.has(a)), owner: "agent",
    agentCommand: c,
    ...(c.choices ? { children: c.choices.map((choice) => ({ id: choice.value, description: choice.description, value: `/${c.name} ${choice.value}` })) } : {}),
  }));
}

function pluginMenu(commands: readonly AgentCommandDescriptor[], plugins: readonly TuiExtensionCommand[]): SlashMenuItem[] {
  const used = new Set([...catalog,...executableCommands,...agentMenu(commands)]
    .flatMap(command=>[command.id,...(command.aliases??[])]));
  return plugins.flatMap(plugin=>{
    if(!plugin.run || !/^[a-z][a-z0-9_.:-]*$/u.test(plugin.id) || used.has(plugin.id)) return [];
    used.add(plugin.id);
    return [{owner:"plugin" as const,id:plugin.id,description:plugin.description,argument:plugin.argument,
      required:plugin.argument?.startsWith("<"),pluginCommand:plugin}];
  });
}
export function matchSlashCommands(input: string, commands: readonly AgentCommandDescriptor[] = [],
  plugins: readonly TuiExtensionCommand[] = []): readonly SlashMenuItem[] | undefined {
  if (!/^\/[a-z0-9_.:-]*$/u.test(input)) return undefined;
  const prefix = input.slice(1);
  return [...catalog,...agentMenu(commands),...pluginMenu(commands,plugins)]
    .filter(command=>command.id.startsWith(prefix)||command.aliases?.some(alias=>alias.startsWith(prefix)));
}
export function resolveSlashCommand(input: string, commands: readonly AgentCommandDescriptor[] = [],
  plugins: readonly TuiExtensionCommand[] = []): { command: SlashMenuItem; argument: string } | undefined {
  const parsed=parseComposerCommand(input);
  if(!parsed)return;
  const command=[...executableCommands,...agentMenu(commands),...pluginMenu(commands,plugins)]
    .find(entry=>entry.id===parsed.name||entry.aliases?.includes(parsed.name));
  if(command&&(command.owner==="agent"||!parsed.argument||command.argument))return {command,argument:parsed.argument};
}

// These actions are owned by the shell, not by the attached protocol's composer.
const sharedProtocolCommandIds = new Set([
  "sessions", "settings", "new", "switch", "model", "login", "logout", "register", "root", "theme", "raw", "quit", "marketplace",
]);
export const sharedProtocolCommands = executableCommands.filter(command => sharedProtocolCommandIds.has(command.id));
export function isSharedProtocolCommand(input: string): boolean {
  const id = resolveSlashCommand(input)?.command.id;
  return id !== undefined && sharedProtocolCommandIds.has(id);
}

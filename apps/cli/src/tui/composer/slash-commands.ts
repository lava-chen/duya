import type { AgentCommandDescriptor } from "@duya/harness/protocol";

export interface SlashMenuItem {
  readonly owner?: "agent";
  readonly id: string;
  readonly description: string;
  readonly argument?: string;
  readonly required?: boolean;
  readonly aliases?: readonly string[];
  readonly value?: string;
  readonly children?: readonly SlashMenuItem[];
}

const catalog: readonly SlashMenuItem[] = [
  {
    id: "settings",
    description: "Open a setting to change",
    children: [
      { id: "theme", description: "Change terminal colors", children: [
        { id: "dark", description: "Use the dark palette", value: "/theme dark" },
        { id: "light", description: "Use the light palette", value: "/theme light" },
      ] },
      { id: "model", description: "Browse and select a model", value: "/model" },
      { id: "login", description: "Sign in to a model provider", value: "/login" },
      { id: "register", description: "Register a model profile", value: "/register" },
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
      { id: "new", description: "Start a new session", value: "/new" },
      { id: "fork", description: "Fork at the current checkpoint", value: "/fork" },
      { id: "switch", description: "Choose a session to switch to", value: "/sessions" },
    ],
  },
  { id: "model", aliases: ["models"], description: "Browse ready models (or /model all)", argument: "[all|query|refresh [provider]]", value: "/model" },
  { id: "login", description: "Sign in to a provider via OAuth or API key", argument: "[<providerId> [apiKey]]", value: "/login" },
  { id: "logout", description: "Remove stored provider credentials", argument: "[<accountId>]", value: "/logout" },
  { id: "register", description: "Register a model profile for use", argument: "[<provider:modelId> [profileId]]", value: "/register" },
  { id: "new", description: "Start a new session", value: "/new" },
  { id: "cancel", description: "Cancel the current turn", value: "/cancel" },
  { id: "approve", description: "Approve the pending request", value: "/approve" },
  { id: "deny", description: "Deny the pending request", value: "/deny" },
  { id: "quit", aliases: ["exit"], description: "Exit Duya", value: "/quit" },
];

const executableCommands: readonly SlashMenuItem[] = [
  { id: "sessions", description: "Browse and switch sessions" },
  { id: "settings", description: "Open settings and keybindings" },
  { id: "new", description: "Start a new session" },
  { id: "switch", argument: "<session ID>", required: true, description: "Switch by session ID or prefix" },
  { id: "theme", argument: "[dark|light]", description: "Change the terminal palette" },
  { id: "raw", argument: "[on|off]", description: "Toggle raw event inspection" },
  { id: "fork", argument: "[checkpoint]", description: "Fork the current session" },
  { id: "cancel", description: "Cancel the current turn" },
  { id: "approve", description: "Approve the pending request" },
  { id: "deny", description: "Deny the pending request" },
  { id: "quit", aliases: ["exit"], description: "Exit Duya" },
  { id: "model", aliases: ["models"], argument: "[all|query|refresh [provider]]", description: "Browse ready models (or /model all)" },
  { id: "login", argument: "[<providerId> [apiKey]]", description: "Sign in to a provider via OAuth or API key" },
  { id: "logout", argument: "[<accountId>]", description: "Remove stored provider credentials" },
  { id: "register", argument: "[<provider:modelId> [profileId]]", description: "Register a model profile for use" },
];

function agentMenu(commands: readonly AgentCommandDescriptor[]): SlashMenuItem[] {
  const reserved = new Set([...catalog, ...executableCommands].flatMap((c) => [c.id, ...(c.aliases ?? [])]));
  return commands.filter((c) => !reserved.has(c.name)).map((c) => ({
    id: c.name, description: c.description, argument: c.argument, required: c.required,
    aliases: c.aliases?.filter((a) => !reserved.has(a)), owner: "agent",
  }));
}

export function matchSlashCommands(input: string, commands: readonly AgentCommandDescriptor[] = []): readonly SlashMenuItem[] | undefined {
  if (!input.startsWith("/") || /[^a-z-]/.test(input.slice(1))) return undefined;
  const prefix = input.slice(1);
  return [...catalog, ...agentMenu(commands)].filter((command) => command.id.startsWith(prefix) ||
    command.aliases?.some((alias) => alias.startsWith(prefix)));
}

export function resolveSlashCommand(input: string, commands: readonly AgentCommandDescriptor[] = []): { command: SlashMenuItem; argument: string } | undefined {
  const match = /^\/([a-z-]+)(?:[ \t]+([^\n]+))?$/.exec(input);
  if (!match) return undefined;
  const [, name, value] = match;
  const command = [...executableCommands, ...agentMenu(commands)].find((entry) => entry.id === name || entry.aliases?.includes(name));
  if (command && (command.owner === "agent" || value === undefined || command.argument)) {
    return { command, argument: value ?? "" };
  }
}

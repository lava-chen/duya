interface SlashCommand {
  readonly id: string;
  readonly description: string;
  readonly argument?: string;
  readonly required?: boolean;
  readonly aliases?: readonly string[];
}

const commands = [
  { id: "sessions", description: "Browse and switch sessions" },
  { id: "new", description: "Start a new session" },
  { id: "switch", argument: "<session ID>", required: true, description: "Switch by session ID or prefix" },
  { id: "settings", description: "Open settings and keybindings" },
  { id: "theme", argument: "[dark|light]", description: "Change the terminal palette" },
  { id: "raw", description: "Toggle raw event inspection" },
  { id: "fork", argument: "[checkpoint]", description: "Fork the current session" },
  { id: "cancel", description: "Cancel the current turn" },
  { id: "approve", description: "Approve the pending request" },
  { id: "deny", description: "Deny the pending request" },
  { id: "model", aliases: ["models"], argument: "[all|query|refresh [provider]]", description: "Browse ready models (or /model all)" },
  { id: "login", argument: "[<providerId> [apiKey]]", description: "Sign in to a provider via OAuth or API key" },
  { id: "logout", argument: "[<accountId>]", description: "Remove stored provider credentials" },
  { id: "register", argument: "[<provider:modelId> [profileId]]", description: "Register a model profile for use" },
  { id: "quit", aliases: ["exit"], description: "Exit Duya" },
] as const satisfies readonly SlashCommand[];

type CommandId = (typeof commands)[number]["id"];
export type SlashMenuItem = SlashCommand & { readonly id: CommandId };
const catalog: readonly SlashMenuItem[] = commands;

export function matchSlashCommands(input: string): readonly SlashMenuItem[] | undefined {
  if (!input.startsWith("/") || /[^a-z-]/.test(input.slice(1))) return undefined;
  const prefix = input.slice(1);
  return catalog.filter((command) => command.id.startsWith(prefix) ||
    command.aliases?.some((alias) => alias.startsWith(prefix)));
}

export function resolveSlashCommand(input: string): { command: SlashMenuItem; argument: string } | undefined {
  const match = /^\/([a-z-]+)(?:[ \t]+([^\n]+))?$/.exec(input);
  if (!match) return undefined;
  const [, name, value] = match;
  const command = catalog.find((entry) => entry.id === name || entry.aliases?.includes(name));
  if (command && (value === undefined || command.argument)) {
    return { command, argument: value ?? "" };
  }
}

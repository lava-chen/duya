import type { MarketplacePort } from "@duya/plugin";
import { marketplaceInstallable, marketplaceMatches, marketplaceStatus, marketplaceText } from "../tui/marketplace-display.js";

const usage = "Usage: duya plugin marketplace list [query] | show <id> | install <id> <version>";

export async function runMarketplaceCommand(
  port: MarketplacePort,
  argv: readonly string[],
  write: (output: string) => void = output => { process.stdout.write(output); },
): Promise<void> {
  const [mode = "list", ...args] = argv;
  if (mode === "--help" || mode === "-h") {
    write(usage + "\n");
    return;
  }
  if (mode !== "list" && !(mode === "show" && args.length === 1) &&
      !(mode === "install" && args.length === 2)) throw new Error(usage);
  // Print only a sanitized error message; arbitrary remote text must not enter the terminal.
  try {
    const items = await port.list();
    if (mode === "list") {
      const found = items.filter(item => marketplaceMatches(item, args.join(" ")));
      if (found.length === 0) write("No matching plug-ins.\n");
      else for (const item of found) {
        write(`${marketplaceText(item.id)}\t${marketplaceText(item.version)}\t${marketplaceText(item.name)}\t${marketplaceStatus(item)}\n`);
      }
      return;
    }
    const found = items.find(item => item.id === args[0] && (mode === "show" || item.version === args[1]));
    if (!found) throw new Error("Plug-in or version not found in the catalog.");
    if (mode === "show") {
      write([`${found.name} (${found.id}) ${found.version}`, `${found.publisher} · ${found.kind}`,
        found.description, marketplaceStatus(found), found.reason].filter(Boolean).map(value => marketplaceText(value!)).join("\n") + "\n");
      return;
    }
    if (found.installedVersion === found.version) {
      write(`${marketplaceText(found.id)} ${marketplaceText(found.version)} is already installed.\n`);
      return;
    }
    if (!marketplaceInstallable(found)) throw new Error(found.installedVersion ? "Changing installed versions is not supported yet." : found.reason ?? "This plug-in requires migration.");
    await port.install(found.id, found.version);
    write(`Installed ${marketplaceText(found.id)} ${marketplaceText(found.version)} locally.\n`);
  } catch (error) {
    throw new Error(marketplaceText(error instanceof Error ? error.message : "Marketplace request failed."), { cause: error });
  }
}

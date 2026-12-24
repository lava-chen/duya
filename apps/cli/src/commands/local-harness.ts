import { inspectLocalHarness, mutateLocalHarness, type LocalHarnessServiceOptions } from "@duya/client/host";

export const LOCAL_HARNESS_COMMAND_OUTPUT_SINK = 2 as const;

const actions = ["install-local", "enable", "disable", "uninstall"] as const;

export function isLocalHarnessCommand(action?: string): boolean {
  return actions.some(candidate => candidate === action);
}

export async function runLocalHarnessCommand(options: LocalHarnessServiceOptions, argv: string[],
  emit: (line: string) => void = line => { process.stdout.write(line + "\n"); }) {
  const [action, argument, option, ...extra] = argv;
  if (!argument || extra.length || (action === "install-local" ? option !== "--trust" : option !== undefined)) {
    throw new Error("Usage: duya plugin install-local <artifact-directory> --trust | enable <id> | disable <id> | uninstall <id>");
  }
  if (process.env.DUYA_KERNEL_WS_URL?.trim()) throw new Error("Local Harness management requires a local Kernel.");
  const context = { ...options, socketPath: process.env.DUYA_KERNEL_SOCKET?.trim() || undefined };
  if (action === "install-local") {
    const approved = inspectLocalHarness(argument);
    const result = await mutateLocalHarness(context, { kind: "install", directory: argument, approvedIntegrity: approved.integrity });
    emit(result.message);
    if (result.runtimeWarning) emit(result.runtimeWarning);
    return result;
  }
  if (action !== "enable" && action !== "disable" && action !== "uninstall") throw new Error("Invalid Harness operation.");
  const result = await mutateLocalHarness(context, { kind: action, id: argument });
  emit(result.message);
  if (result.runtimeWarning) emit(result.runtimeWarning);
  return result;
}

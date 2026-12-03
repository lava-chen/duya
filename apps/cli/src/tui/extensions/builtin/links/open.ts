import { spawn } from "node:child_process";
import { isLinkTarget, type LinkTarget } from "../../../links/target.js";

export function openCommand(target: LinkTarget, platform: NodeJS.Platform, editor?: string): { command: string; args: string[] } {
  if (!isLinkTarget(target)) throw new Error("Invalid link target");
  if (target.kind === "file" && target.line && (editor === "code" || editor === "codium")) {
    return { command: editor, args: ["--goto", `${target.path}:${target.line}:${target.column ?? 1}`] };
  }
  const destination = target.kind === "file" ? target.path : target.href;
  if (platform === "darwin") return { command: "open", args: [destination] };
  if (platform === "win32") return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", destination] };
  return { command: "xdg-open", args: [destination] };
}

export async function openTarget(target: LinkTarget): Promise<void> {
  const { command, args } = openCommand(target, process.platform, process.env.DUYA_EDITOR);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore", shell: false });
    // Openers normally exit immediately. Some remain attached to the viewer,
    // so stop waiting after a grace period without terminating the opened app.
    const grace = setTimeout(resolve, 1000);
    child.once("error", (error) => { clearTimeout(grace); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(grace);
      if (code === 0) resolve();
      else reject(new Error(`Could not open link (${command} exited ${code ?? "by signal"})`));
    });
    child.once("spawn", () => child.unref());
  });
}

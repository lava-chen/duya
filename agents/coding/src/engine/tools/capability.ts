export type ToolCapability =
  | { kind: "filesystem"; actions: readonly string[] }
  | { kind: "process"; mode: "shell" | "direct" }
  | { kind: "process"; mode: "fixed"; cwd: string; program: string; args: readonly (readonly string[])[];
      env: Readonly<Record<string, string>>; timeoutMs: number; requiresFilesystemRead?: boolean }
  | { kind: "actor"; action: "spawn" | "list" | "wait" | "send" | "cancel" | "kill";
      requires?: readonly ("list" | "read_entries")[] }
  | { kind: "resources"; targets: ReadonlyArray<{ resource: string; action: string; schema?: JsonValue }> };
import type { JsonValue } from "@duya-ai/protocol";

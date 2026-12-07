export type ToolCapability =
  | { kind: "filesystem"; actions: readonly string[] }
  | { kind: "process"; mode: "shell" | "direct" }
  | { kind: "actor"; action: "spawn" | "list" | "wait" | "send" | "cancel" | "kill";
      requires?: readonly ("list" | "read_entries")[] }
  | { kind: "resources"; targets: ReadonlyArray<{ resource: string; action: string; schema?: JsonValue }> };
import type { JsonValue } from "@duya-ai/protocol";

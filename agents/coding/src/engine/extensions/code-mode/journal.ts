import type { JsonValue } from "@duya-ai/protocol";
import type { CodeModeHost } from "./types.js";

type Kind = "codemode.started" | "codemode.invocation.requested" | "codemode.invocation.completed" |
  "codemode.store.updated" | "codemode.failed" | "codemode.completed";

export function createCodeModeJournal(host: CodeModeHost) {
  let tail = Promise.resolve();
  return {
    record(kind: Kind, details: Record<string, JsonValue> = {}): Promise<void> {
      // Parallel guest calls share one Actor checkpoint/head. Commit each entry in order,
      // without logging script text, tool arguments, console, or raw file contents.
      const data = {
        kind, outer_call_id: host.outerCallId, assistant_entry_id: host.assistantEntryId, ...details,
      };
      const payload = Buffer.byteLength(JSON.stringify(data)) <= 2_048 ? data : { kind, truncated: true };
      const write = tail.then(async () => {
        await host.commit([{ kind, data: payload }]);
        try {
          void host.emit({ topic: kind, correlationId: host.outerCallId, payload }).catch(() => {});
        } catch { /* only durable audit is authoritative */ }
      });
      tail = write.catch(() => {});
      return write;
    },
  };
}

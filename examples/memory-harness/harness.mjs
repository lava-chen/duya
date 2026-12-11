import { connectHarness } from "@duya-ai/harness-sdk";
import { createMemoryAdapter } from "@duya-ai/harness-sdk/memory";
import { readFileSync } from "node:fs";

// A Host supplies contract bindings and grants before delivering the first input.
const conn = await connectHarness();
const boot = await conn.bootstrap();
const message = await conn.receive({ timeoutMs: 10000 });
const adapter = createMemoryAdapter(conn);
const available = await adapter.discover();
const tools = adapter.tools().map(tool => tool.name);
const alpha = await adapter.invoke("page", { binding_id: "memory:alpha", topic: "build" });
const beta = await adapter.invoke("page", { binding_id: "memory:beta", topic: "build" });
const invoke = (action, args) => conn.contracts.invoke("memory", action, args, { onTrap: "return_pending" });
let trace = "allowed";
try { await invoke("trace", { binding_id: "alpha", query: "build" }); } catch (error) { trace = error.code; }
let propose = "allowed";
try { await invoke("propose", { binding_id: "alpha" }); } catch (error) { propose = error.code; }
let databaseAccess = true;
try { readFileSync(message.payload.databasePath); } catch { databaseAccess = false; }
const entryId = "e_" + crypto.randomUUID();
await conn.commit({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
  headEntryId: entryId, appendEntries: [{ entry_id: entryId, kind: "test.memory.contract",
    data: { available, tools, alpha: alpha.output, beta: beta.output, trace, propose, databaseAccess } }], terminal: true });
await conn.close();

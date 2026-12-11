import { expect, test } from "vitest";
import { parseReflectionAction } from "./reflection-action.mts";

const output = (text: string) => ({ content: [{ type: "thinking", text: "ignored" }, { type: "text", text }] });

test("allows exact JSON actions without forwarding model-controlled extra fields", () => {
  expect(parseReflectionAction(output('{"action":"read","session_id":"actor-1","entry_id":"entry-1","workspace":"other"}')))
    .toEqual({ action: "read", session_id: "actor-1", entry_id: "entry-1" });
  expect(parseReflectionAction(output('```json\n{"action":"finish","claims":[]}\n```')))
    .toEqual({ action: "finish", claims: [] });
});

test("returns malformed and incomplete envelopes to the bounded correction path", () => {
  for (const invalid of ["I will do the search.\nsearch(query='a')",
    '{"action":"read","session_id":"actor-1"}', '{"action":"notes","query":""}', '{"action":"finish"}']) {
    expect(parseReflectionAction(output(invalid))).toBeUndefined();
  }
  expect(() => parseReflectionAction(output("x".repeat(6401)))).toThrow(/budget/);
});

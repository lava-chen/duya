import { expect, it } from "vitest";
import { eligibleForAutomaticPublish } from "./publish-policy.mts";
const legal = { type: "add", entry: { key: "unit-tests", value: "Use Vitest for unit tests.", author_kind: "dream",
  category: "convention", reflection: { kind: "note", depends_on: [], related_keys: [] } } };
it("allows only the explicitly recognized class of standalone new conventions", () => {
  expect(eligibleForAutomaticPublish([legal])).toBe(true);
  expect(eligibleForAutomaticPublish([])).toBe(false);
  for (const other of [
    { ...legal, type: "conflict_needs_review" },
    { ...legal, type: "supersede" },
    { ...legal, entry: { ...legal.entry, value: "Use Vitest for unit tests. Token is private." } },
    { ...legal, entry: { ...legal.entry, key: "alice:medical" } },
    { ...legal, entry: { ...legal.entry, reflection: { ...legal.entry.reflection, related_keys: ["other"] } } },
  ]) expect(eligibleForAutomaticPublish([legal, other])).toBe(false);
});

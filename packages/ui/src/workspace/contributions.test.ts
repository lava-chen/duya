import { expect, it } from "vitest";
import { listWorkbenchRailActions, listWorkbenchViews, resolveWorkbenchView } from "./contributions";

const register = <T,>(...values: T[]) => values.map((reg, registrationOrder) => ({ reg, registrationOrder }));

it("resolves the strongest view without changing the existing panel discovery order", () => {
  const files = { id: "files", marker: "Files", priority: 0 };
  const review = { id: "review", marker: "Review" };
  const weaker = { id: "review", marker: "weaker", priority: -1 };
  const later = { id: "files", marker: "later Files", priority: 0 };
  const entries = register(files, review, weaker, later);
  expect(resolveWorkbenchView(entries, "files")).toBe(later);
  expect(resolveWorkbenchView(entries, "review")).toBe(review);
  expect(resolveWorkbenchView(entries, "missing")).toBeNull();
  expect(listWorkbenchViews(entries)).toEqual([review, later]);
  expect(entries.map(entry => entry.reg)).toEqual([files, review, weaker, later]);
});

it("keeps rail order stable and does not take ownership of actions", () => {
  const files = { id: "files", order: 10 };
  const another = { id: "other", order: 10 };
  const review = { id: "review" };
  expect(listWorkbenchRailActions(register(review, files, another))).toEqual([files, another, review]);
});

import { expect, it } from "vitest";
import { isSharedProtocolCommand, matchSlashCommands, resolveSlashCommand } from "./slash-commands.js";

const effortCommand = {
  name: "effort",
  description: "Set reasoning effort for this session",
  argument: "[default|low|medium|high|xhigh]",
  choices: ["default", "low", "medium", "high", "xhigh"].map((value) => ({ value, description: value })),
};

it("lists reasoning effort under the model menu and routes it through model", () => {
  const root = matchSlashCommands("/", [effortCommand]);
  const model = root?.find((item) => item.id === "model");
  expect(root?.some((item) => item.id === "effort")).toBe(false);
  expect(model?.children?.find((item) => item.id === "effort")?.children?.map((item) => item.value)).toEqual([
    "/model effort default",
    "/model effort low",
    "/model effort medium",
    "/model effort high",
    "/model effort xhigh",
  ]);
  expect(resolveSlashCommand("/model effort high", [effortCommand])).toMatchObject({
    command: { id: "model" },
    argument: "effort high",
  });
});


it("lists Marketplace in the shared shell and accepts a search query", () => {
  expect(matchSlashCommands("/mark")?.map(command => command.id)).toEqual(["marketplace"]);
  expect(resolveSlashCommand("/marketplace word docs")).toMatchObject({
    command: { id: "marketplace" }, argument: "word docs",
  });
  expect(isSharedProtocolCommand("/marketplace word docs")).toBe(true);
});

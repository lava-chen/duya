import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { desktopCodingTitles, firstTitleInput, generatedTitle } from "./coding-titles";
import { chooseTitleModel } from "@duya/client/host";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const msg = (text: string, flags = {}) => ({ kind: "conversation.user_msg", data: { content: [{ type: "text", text }], ...flags } });
const model = { id: "exact", label: "Fast", account: "Local" };
function setup() {
  const root = mkdtempSync(join(tmpdir(), "duya-title-test-"));
  roots.push(root);
  const generateTitle = vi.fn(async (_route: string, _input: string, _signal: AbortSignal) => '{"title":"修复加载逻辑"}');
  const connect = vi.fn(async () => ({
    actors: {
      get: async () => ({ actor: { metadata: { protocol: "duya.coding/v1" }, parent_actor_id: null, fork_source: null } }),
      entries: async () => ({ entries: [
        msg("ignore this", { isSteer: true }), msg("我要修一下加载逻辑"), msg("second is private"),
        { kind: "conversation.tool_result", data: { output: "tool result must not escape" } },
      ] }),
    },
    close() {},
  })) as unknown as NonNullable<Parameters<typeof desktopCodingTitles>[0]["connect"]>;
  const make = () => desktopCodingTitles({
    connect, dataDir: () => root, socket: () => "unused", protocol: "duya.coding/v1",
    catalog: () => ({ generateTitle, titleModelOptions: async () => [model] }),
  });
  return { make, generateTitle };
}

it("uses the first real user text only and bounds it on a UTF-8 boundary", () => {
  const text = firstTitleInput([
    msg("skip", { senderKind: "actor" }), msg("skip", { isSteer: true }), msg("🌧".repeat(500)), msg("not this"),
  ])!;
  expect(text).toBe("🌧".repeat(160));
  expect(generatedTitle('{"title":"A\u202e B"}')).toBe("A B");
  expect(generatedTitle("not JSON")).toBeUndefined();
});

it("persists the model choice and generated title once without rereading history on reopen", async () => {
  const { make, generateTitle } = setup();
  const service = make();
  expect(await service("coding-title-settings", null)).toEqual({ choice: "auto", models: [model] });
  await service("coding-title-settings-save", "exact");
  expect(await make()("coding-title-generate", { id: "one" })).toBe("修复加载逻辑");
  expect(generateTitle).toHaveBeenCalledExactlyOnceWith("exact", "我要修一下加载逻辑", expect.any(AbortSignal));
  expect(await make()("coding-title-list", ["one"])).toEqual({ one: "修复加载逻辑" });
  await make()("coding-title-generate", { id: "one" });
  expect(generateTitle).toHaveBeenCalledTimes(1);
});

it("preserves a manual rename even if an outstanding model response arrives later", async () => {
  const { make, generateTitle } = setup();
  const service = make();
  let finish!: (response: string) => void;
  generateTitle.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const task = service("coding-title-generate", { id: "one" });
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(await service("coding-title-list", ["one"])).toEqual({ one: "我要修一下加载逻辑" });
  expect(await service("coding-title-rename", { id: "one", title: "手动标题" })).toBe("手动标题");
  expect(generateTitle.mock.calls[0]![2].aborted).toBe(true);
  finish('{"title":"不应覆盖"}');
  await task;
  expect(await make()("coding-title-list", ["one"])).toEqual({ one: "手动标题" });
});

it("never calls a model while disabled and preserves the preview on failures", async () => {
  const { make, generateTitle } = setup();
  const service = make();
  await service("coding-title-settings-save", "off");
  expect(await service("coding-title-generate", { id: "one" })).toBe("我要修一下加载逻辑");
  expect(generateTitle).not.toHaveBeenCalled();
  await service("coding-title-settings-save", "auto");
  generateTitle.mockRejectedValueOnce(new Error("network failure"));
  expect(await service("coding-title-generate", { id: "two" })).toBe("我要修一下加载逻辑");
});

it("picks lowest known catalog cost, never treats unpriced models as free, and honors manual choices", () => {
  const rows = [
    { id: "unknown", enabled: true, textCapable: true },
    { id: "disabled", enabled: false, textCapable: true, titleCost: 0 },
    { id: "nontext", enabled: true, textCapable: false, titleCost: 0 },
    { id: "medium", enabled: true, textCapable: true, titleCost: 24 },
    { id: "cheap", enabled: true, textCapable: true, titleCost: 2 },
  ];
  const key = (row: typeof rows[number]) => row.id;
  expect(chooseTitleModel(rows, "auto", key)?.id).toBe("cheap");
  expect(chooseTitleModel(rows.slice(0, 3), "auto", key)).toBeUndefined();
  expect(chooseTitleModel(rows, "unknown", key)?.id).toBe("unknown");
  expect(chooseTitleModel(rows, "disabled", key)).toBeUndefined();
});

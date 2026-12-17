import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { desktopCodingOpenFolder } from "./coding-session-git";

const { get, close } = vi.hoisted(() => ({ get: vi.fn(), close: vi.fn() }));
vi.mock("@duya-ai/client-sdk/ws", () => ({ connectWsClient: async () => ({ actors: { get }, close }) }));

it("opens only the canonical Actor root, rejecting remote, changed, and private paths", async () => {
  const base = await mkdtemp(join(tmpdir(), "duya-reveal-"));
  const workspace = join(base, "workspace"), data = join(base, "private"), link = join(base, "link");
  const protocol = "duya.coding/v1", id = "act_00000000000000000000000000";
  const open = vi.fn(async () => "");
  const receive = desktopCodingOpenFolder(async () => ({ localConnectorHost: true, wsUrl: "unused", token: "unused" }), protocol, () => data, open);
  const fake = (kind: string, path: string) => ({ actor: { metadata: { protocol },
    environment: { environment: { kind }, workspace: { roots: [{ path }] } } } });
  try {
    await mkdir(workspace); await mkdir(data); await symlink(workspace, link, "dir");
    get.mockResolvedValue(fake("local", workspace));
    await receive({ id, path: "/ignored" });
    expect(open).toHaveBeenCalledExactlyOnceWith(workspace);
    for (const input of [fake("ssh", workspace), fake("local", data), fake("local", base), fake("local", link)]) {
      get.mockResolvedValue(input);
      await expect(receive({ id })).rejects.toThrow("could not be opened");
    }
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(5);
  } finally { await rm(base, { force: true, recursive: true }); }
});

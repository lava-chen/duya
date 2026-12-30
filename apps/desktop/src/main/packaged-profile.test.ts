import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); vi.unstubAllEnvs(); });

it("isolates the new RPM profile from old data and rejects a mismatched executable", async () => {
  const home = mkdtempSync(join(tmpdir(), "duya-rpm-profile-"));
  try {
    vi.doMock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), homedir: () => home }));
    const { applyPackagedProfile } = await import("./packaged-profile");
    writeFileSync(join(home, "package.json"), JSON.stringify({ duyaPackagedProfile: "linux-rpm-isolated-v1", desktopName: "duya-desktop-new.desktop" }));
    const setPath = vi.fn();
    const app = { isPackaged: true, getAppPath: () => home, getPath: () => "/opt/DUYA-Desktop/duya-desktop-new", setPath };
    vi.stubEnv("DUYA_DATA_ROOT", "old-root");
    applyPackagedProfile(app);
    expect(process.env.DUYA_DATA_ROOT).toBe(join(home, ".duya-desktop-rpm/state"));
    expect(setPath).toHaveBeenCalledWith("userData", join(home, ".duya-desktop-rpm/electron"));
    expect(() => applyPackagedProfile({ ...app, getPath: () => "/opt/DUYA/duya" })).toThrow(/identity/);
    expect(readFileSync(join(home, "package.json"), "utf8")).toContain("linux-rpm-isolated-v1");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

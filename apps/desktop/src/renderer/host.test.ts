import { describe, expect, it } from "vitest";
import { canCreateDesktopLocalSessions } from "./host";
import type { KernelEndpoint } from "../shared/ipc-contract";

const endpoint: KernelEndpoint = { mode: "embedded", wsUrl: "ws://127.0.0.1:1234/", token: "a".repeat(64), localConnectorHost: true };
const packaged = { isDev: false, localHarnessDev: false };
const dev = { isDev: true, localHarnessDev: true };

describe("Desktop session capability", () => {
  it("requires paired ownership and affirmative registration on the packaged path", () => {
    expect(canCreateDesktopLocalSessions(endpoint, packaged, false)).toBe(false);
    const ready = { ...endpoint, packagedLocalHarnessReady: true as const };
    expect(canCreateDesktopLocalSessions(ready, packaged, false)).toBe(true);
    expect(canCreateDesktopLocalSessions({ ...ready, localConnectorHost: undefined }, packaged, false)).toBe(false);
    expect(canCreateDesktopLocalSessions(ready, packaged, true)).toBe(false);
    expect(canCreateDesktopLocalSessions({ ...ready, mode: "external" }, packaged, false)).toBe(false);
    expect(canCreateDesktopLocalSessions(endpoint, { ...packaged, localHarnessDev: true }, false)).toBe(false);
  });

  it("keeps development opt-in explicit and denies external authority", () => {
    expect(canCreateDesktopLocalSessions(endpoint, dev, false)).toBe(true);
    expect(canCreateDesktopLocalSessions(endpoint, { ...dev, localHarnessDev: false }, false)).toBe(false);
    expect(canCreateDesktopLocalSessions(endpoint, dev, true)).toBe(false);
    expect(canCreateDesktopLocalSessions({ ...endpoint, mode: "external" }, dev, false)).toBe(false);
  });
});

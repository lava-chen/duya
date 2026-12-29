import { describe, expect, it } from "vitest";
import { resolveDesktopNodeRuntime } from "./node-runtime";

describe("resolveDesktopNodeRuntime", () => {
  it("prefers DUYA_NODE_BIN override when non-empty", () => {
    expect(
      resolveDesktopNodeRuntime({
        isPackaged: true,
        execPath: "/Applications/Duya.app/Contents/MacOS/Duya",
        env: { DUYA_NODE_BIN: "  /usr/local/bin/node  " },
      }),
    ).toEqual({ program: "/usr/local/bin/node", env: {} });
  });

  it("ignores blank DUYA_NODE_BIN and falls through to packaged Electron mode", () => {
    expect(
      resolveDesktopNodeRuntime({
        isPackaged: true,
        execPath: "/Applications/Duya.app/Contents/MacOS/Duya",
        env: { DUYA_NODE_BIN: "   " },
      }),
    ).toEqual({
      program: "/Applications/Duya.app/Contents/MacOS/Duya",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
  });

  it("sets ELECTRON_RUN_AS_NODE for packaged apps even when executable is renamed", () => {
    expect(
      resolveDesktopNodeRuntime({
        isPackaged: true,
        execPath: "C:\\Program Files\\Duya\\Duya.exe",
      }),
    ).toEqual({
      program: "C:\\Program Files\\Duya\\Duya.exe",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
  });

  it("sets ELECTRON_RUN_AS_NODE for unpackaged electron binary on POSIX", () => {
    expect(
      resolveDesktopNodeRuntime({
        isPackaged: false,
        execPath: "/repo/node_modules/electron/dist/electron",
      }),
    ).toEqual({
      program: "/repo/node_modules/electron/dist/electron",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
  });

  it("sets ELECTRON_RUN_AS_NODE for unpackaged Electron.exe on Windows", () => {
    expect(
      resolveDesktopNodeRuntime({
        isPackaged: false,
        execPath: "C:\\repo\\node_modules\\electron\\dist\\Electron.exe",
      }),
    ).toEqual({
      program: "C:\\repo\\node_modules\\electron\\dist\\Electron.exe",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
  });

  it("leaves env empty for regular node binary when unpackaged", () => {
    expect(
      resolveDesktopNodeRuntime({
        isPackaged: false,
        execPath: "/usr/bin/node",
      }),
    ).toEqual({ program: "/usr/bin/node", env: {} });
  });
});

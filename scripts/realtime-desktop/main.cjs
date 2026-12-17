"use strict";

const { app } = require("electron");
const { join } = require("node:path");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");

const demoStorage = mkdtempSync(join(tmpdir(), "duya-live-demo-"));
app.setPath("userData", demoStorage);
app.setPath("sessionData", demoStorage);
process.on("exit", () => {
  try {
    rmSync(demoStorage, { recursive: true, force: true });
  } catch {}
});

const live = require("../../apps/desktop/live/workbench.cjs");
live.registerLive();
app
  .whenReady()
  .then(() =>
    live.openLive(
      process.argv.includes("--gemini")
        ? "gemini"
        : process.argv.includes("--luna-text")
          ? "text"
          : process.argv.includes("--workbench")
            ? "sample"
            : "fixture",
    ),
  );
app.on("window-all-closed", () => app.quit());

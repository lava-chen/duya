import { app, dialog, type BrowserWindow } from "electron";
import type { DesktopMenuAction } from "../shared/ipc-contract";

function isMenuAction(value: unknown): value is DesktopMenuAction {
  return typeof value === "string" && [
    "undo", "redo", "cut", "copy", "paste", "selectAll",
    "zoomIn", "zoomOut", "resetZoom", "closeWindow", "live", "about",
  ].includes(value);
}

export async function runDesktopMenuAction(window: BrowserWindow, value: unknown): Promise<void> {
  if (!isMenuAction(value)) throw new Error("Unknown Desktop menu action");
  const contents = window.webContents;
  switch (value) {
    case "undo": contents.undo(); break;
    case "redo": contents.redo(); break;
    case "cut": contents.cut(); break;
    case "copy": contents.copy(); break;
    case "paste": contents.paste(); break;
    case "selectAll": contents.selectAll(); break;
    case "zoomIn": contents.setZoomFactor(Math.min(2, contents.getZoomFactor() * 1.1)); break;
    case "zoomOut": contents.setZoomFactor(Math.max(0.65, contents.getZoomFactor() / 1.1)); break;
    case "resetZoom": contents.setZoomFactor(1); break;
    case "closeWindow": window.close(); break;
    case "live": require("../../live/workbench.cjs").openLive(); break;
    case "about":
      await dialog.showMessageBox(window, { type: "info", title: "Duya", message: "Duya", detail: app.getVersion() });
      break;
  }
}

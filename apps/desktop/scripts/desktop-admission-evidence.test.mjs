import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { classifyAdmissionAlert, observeDesktopAdmission } from "./desktop-admission-evidence.mjs";

test("classifies known Electron rejection sources without preserving raw alert", () => {
  assert.equal(classifyAdmissionAlert("Error invoking remote method 'sessions:protectedCreate': Error: /private/data/api_key"), "protected-create-ipc-rejected");
  assert.equal(classifyAdmissionAlert("Error invoking remote method 'marketplace:skillMounts': Error: /private/data"), "skill-mount-ipc-rejected");
  assert.equal(classifyAdmissionAlert("Choose an available model before sending."), "model-unselected");
  assert.equal(classifyAdmissionAlert("Error invoking remote method 'models:activate': /private/token"), "model-activate-ipc-rejected");
  assert.equal(classifyAdmissionAlert("unknown sensitive data"), "unclassified");
});
test("records only finite typed Kernel spawn outcomes, per socket", () => {
  const page = new EventEmitter(), ws = new EventEmitter(), other = new EventEmitter();
  const summarize = observeDesktopAdmission(page);
  const frame = (socket, event, obj) => socket.emit(event, { payload: JSON.stringify(obj) });
  page.emit("websocket", ws);
  page.emit("websocket", other);
  frame(ws, "framesent", { frame: "call", id: "a", op: "actors.spawn", payload: { workspace: "/private/data" } });
  frame(other, "framereceived", { frame: "reply", id: "a", ok: true });
  assert.deepEqual(summarize(), [{ outcome: "awaiting-reply" }]);
  frame(ws, "framereceived", { frame: "reply", id: "a", ok: false, error: { code: "INVALID_ARGUMENT", message: "sensitive" } });
  frame(ws, "framesent", { frame: "call", id: "b", op: "actors.spawn" });
  frame(ws, "framereceived", { frame: "reply", id: "b", ok: false, error: { code: "sensitive" } });
  frame(ws, "framesent", { frame: "call", id: "c", op: "actors.spawn" });
  ws.emit("close");
  assert.deepEqual(summarize(), [
    { outcome: "rejected", code: "INVALID_ARGUMENT" }, { outcome: "rejected", code: "UNKNOWN" },
    { outcome: "connection-closed" },
  ]);
});

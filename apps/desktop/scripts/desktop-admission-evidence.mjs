const codes = new Set(["STALE_EPOCH", "LEASE_EXPIRED", "UNAUTHORIZED", "CAPABILITY_DENIED", "QUOTA_EXCEEDED",
  "CHECKPOINT_CONFLICT", "ENTRY_CONFLICT", "VERSION_CONFLICT", "CROSS_MOUNT_RENAME", "EFFECT_CONFLICT",
  "EFFECT_UNKNOWN", "TRAP_DENIED", "ACTOR_NOT_FOUND", "ACTOR_TERMINATED", "RESOURCE_NOT_FOUND", "PROVIDER_CONFLICT",
  "CANCELLED", "DRIVER_TIMEOUT", "DRIVER_ERROR", "SANDBOX_UNAVAILABLE", "INVALID_FRAME", "FRAME_TOO_LARGE",
  "INVALID_ARGUMENT", "INTERNAL_ERROR"]);

export function classifyAdmissionAlert(message) {
  if (typeof message !== "string") return "unclassified";
  if (/^Choose an available model before sending\./i.test(message)) return "model-unselected";
  if (/^Loading model options\./i.test(message)) return "model-catalog-loading";
  if (/Error invoking remote method ['"]models:activate['"]/.test(message)) return "model-activate-ipc-rejected";
  if (/^The selected model route is no longer available\./i.test(message)) return "model-route-unavailable";
  if (/Error invoking remote method ['"]sessions:protectedCreate['"]/.test(message)) return "protected-create-ipc-rejected";
  if (/Error invoking remote method ['"]marketplace:skillMounts['"]/.test(message)) return "skill-mount-ipc-rejected";
  if (/codegraph (?:failed to start|index exceeds)/i.test(message)) return "optional-codegraph-failed";
  if (/local mcp process exited unexpectedly|still running unsandboxed local mcp|and dreaming memory can.t run/i.test(message)) return "local-mcp-launch-blocker";
  if (/could not create a coding session/i.test(message)) return "generic-session-create-error";
  if (/client connection closed|websocket is not open/i.test(message)) return "kernel-connection-unavailable";
  if (/os sandbox.*unavailable/i.test(message)) return "sandbox-unavailable";
  return "unclassified";
}

function parsedFrame(payload) {
  if (typeof payload !== "string" || payload.length > 1_000_000) return;
  try { return JSON.parse(payload); } catch { return; }
}

export function observeDesktopAdmission(page) {
  const outcomes = [];
  page.on("websocket", ws => {
    const pending = new Map();
    ws.on("framesent", ({ payload }) => {
      const frame = parsedFrame(payload);
      if (frame?.frame !== "call" || frame.op !== "actors.spawn" || typeof frame.id !== "string" || pending.size >= 16) return;
      const index = outcomes.push({ outcome: "awaiting-reply" }) - 1;
      pending.set(frame.id, index);
    });
    ws.on("framereceived", ({ payload }) => {
      const frame = parsedFrame(payload);
      if (frame?.frame !== "reply" || !pending.has(frame.id)) return;
      const index = pending.get(frame.id);
      pending.delete(frame.id);
      outcomes[index] = frame.ok === true ? { outcome: "accepted" } : { outcome: "rejected",
        code: codes.has(frame.error?.code) ? frame.error.code : "UNKNOWN" };
    });
    ws.on("close", () => {
      for (const index of pending.values()) outcomes[index] = { outcome: "connection-closed" };
      pending.clear();
    });
  });
  return () => outcomes.slice(0, 16);
}

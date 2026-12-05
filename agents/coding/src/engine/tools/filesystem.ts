import type { ToolCapability } from "./capability.js";

export const readCapability: ToolCapability = { kind: "filesystem", actions: ["read"] };
export const writeCapability: ToolCapability = { kind: "filesystem", actions: ["write"] };
export const editCapability: ToolCapability = { kind: "filesystem", actions: ["read", "write"] };
export const globCapability: ToolCapability = { kind: "filesystem", actions: ["readdir"] };
export const grepCapability: ToolCapability = { kind: "filesystem", actions: ["read"] };

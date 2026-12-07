import { readFileSync } from "node:fs";
import type { EnvironmentSpec } from "@duya-ai/protocol";

export function readEnvironmentTarget(file: string): EnvironmentSpec {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Environment target must be a JSON object");
  }
  const target = raw as Record<string, unknown>;
  if (typeof target.id !== "string" || !target.id.trim()) {
    throw new Error("Environment target requires a non-empty id");
  }
  if (target.kind === "ssh" && typeof target.host === "string" &&
      (target.user == null || typeof target.user === "string") &&
      (target.port == null || typeof target.port === "number" && Number.isInteger(target.port) && target.port > 0 && target.port <= 65535)) {
    return { kind: "ssh", id: target.id, host: target.host, user: target.user ?? null, port: target.port ?? null };
  }
  if (target.kind === "container" && (target.runtime === "docker" || target.runtime === "podman") &&
      typeof target.target === "string") {
    return { kind: "container", id: target.id, runtime: target.runtime, target: target.target };
  }
  throw new Error("Expected an SSH target with host, or a container target with runtime and instance ID");
}

import { describe, expect, it } from "vitest";
import type { CapabilityGrant } from "@duya-ai/protocol";
import { canWriteArtifact, filesystemDecision } from "./registry.js";

function grant(overrides: Partial<CapabilityGrant> = {}): CapabilityGrant {
  return {
    grant_id: "grant",
    actor_id: "actor",
    resource_pattern: "/fs",
    actions: ["write"],
    policy: "allow",
    constraints: {
      path_prefixes: ["/workspace"],
      allowed_hosts: null,
      allowed_methods: null,
      allowed_programs: null,
      allowed_harnesses: null,
      allowed_secrets: null,
      max_timeout_ms: null,
      max_bytes: null,
      extra: null,
    },
    created_at_ms: 0,
    expires_at_ms: null,
    revoked_at_ms: null,
    ...overrides,
  };
}

describe("filesystem permissions", () => {
  it("uses specificity before policy precedence and excludes expired grants", () => {
    const allow = grant();
    const ask = grant({ policy: "ask" });
    const deny = grant({ policy: "deny", resource_pattern: "*" });
    expect(filesystemDecision([deny, allow, ask], "write", "/workspace/file", 10)).toBe("ask");
    expect(filesystemDecision([allow, grant({ policy: "deny" })], "write", "/workspace/file", 10)).toBe("deny");
    expect(filesystemDecision([grant({ expires_at_ms: 10 })], "write", "/workspace/file", 10)).toBe("deny");
    expect(filesystemDecision([allow], "write", "/workspace-other/file", 10)).toBe("deny");
  });

  it("requires an allowed grant and the most specific writable mount", () => {
    const mounts = [
      { virtual_path: "/workspace", mode: "read_write" as const },
      { virtual_path: "/workspace/private", mode: "read_only" as const },
    ];
    expect(canWriteArtifact([grant()], mounts, null, "/workspace/file")).toBe(true);
    expect(canWriteArtifact([grant()], mounts, null, "/workspace/private/file")).toBe(false);
    expect(canWriteArtifact([grant({ policy: "ask" })], mounts, null, "/workspace/file")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import {
  createMediaVerdictRegistry,
  invokeModelWithMediaRetry,
  isMediaRejectionError,
} from "./rejected-media-retry.js";

function mediaRequest(urls: string[], withClaudeThinking = false): ModelCompleteRequest {
  const messages: ModelCompleteRequest["messages"] = [
    {
      role: "user",
      content: [{ type: "image", url: urls[0]!, mimeType: "image/png" }],
    },
  ];
  if (withClaudeThinking) {
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", text: "hmm", signature: "sig-1" },
        { type: "text", text: "seen" },
      ],
    });
  }
  if (urls[1]) {
    messages.push({
      role: "user",
      content: [{ type: "image", url: urls[1], mimeType: "image/png" }],
    });
  }
  return { messages };
}

function media400(message = "invalid params, unsupported image format (2013)") {
  return Object.assign(new Error(message), { status: 400 });
}

describe("rejected-media-retry", () => {
  it("classifies media rejections without matching unrelated errors", () => {
    expect(isMediaRejectionError(media400())).toBe(true);
    expect(isMediaRejectionError(Object.assign(new Error("image too large"), { code: "INVALID_REQUEST" }))).toBe(true);
    expect(isMediaRejectionError(Object.assign(new Error("rate limited image"), { code: "RATE_LIMITED" }))).toBe(false);
    expect(isMediaRejectionError(Object.assign(new Error("cancelled"), { code: "CANCELLED" }))).toBe(false);
    expect(isMediaRejectionError(Object.assign(new Error("bad json"), { status: 400 }))).toBe(false);
  });

  it("passes through requests with no media blocks", async () => {
    const req: ModelCompleteRequest = {
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };
    const seen: number[] = [];
    const res = await invokeModelWithMediaRetry(
      async (_r, attempt) => {
        seen.push(attempt);
        return "ok";
      },
      "gpt-5",
      req,
      { registry: createMediaVerdictRegistry() },
    );
    expect(res).toBe("ok");
    expect(seen).toEqual([0]);
  });

  it("omits newest rejected media, caches verdicts, and preserves accepted media", async () => {
    const registry = createMediaVerdictRegistry();
    const firstReq = mediaRequest(["data:image/png;base64,GOOD"]);
    await invokeModelWithMediaRetry(async () => "ok", "gpt-5", firstReq, { registry });

    const secondReq = mediaRequest(["data:image/png;base64,GOOD", "data:image/png;base64,BAD"]);
    const attempts: ModelCompleteRequest[] = [];
    const res = await invokeModelWithMediaRetry(
      async (req, attempt) => {
        attempts.push(req);
        if (attempt === 0) throw media400();
        return "recovered";
      },
      "gpt-5",
      secondReq,
      { registry },
    );
    expect(res).toBe("recovered");
    expect(attempts).toHaveLength(2);
    // Accepted media stays intact; newest unaccepted media is replaced.
    expect(attempts[1]!.messages[0]!.content[0]!.type).toBe("image");
    expect(attempts[1]!.messages[1]!.content[0]!.type).toBe("text");
    // Original request is never mutated.
    expect(secondReq.messages[1]!.content[0]!.type).toBe("image");

    // Subsequent request omits the cached rejected image up front on attempt 0.
    let nextSeen: ModelCompleteRequest | undefined;
    await invokeModelWithMediaRetry(
      async (req) => {
        nextSeen = req;
        return "ok";
      },
      "gpt-5",
      secondReq,
      { registry },
    );
    expect(nextSeen!.messages[0]!.content[0]!.type).toBe("image");
    expect(nextSeen!.messages[1]!.content[0]!.type).toBe("text");
  });

  it("strips signed thinking blocks on retry for prefix-bound Claude profiles", async () => {
    const registry = createMediaVerdictRegistry();
    const req = mediaRequest(["data:image/png;base64,BAD"], true);
    const seen: ModelCompleteRequest[] = [];
    await invokeModelWithMediaRetry(
      async (r, attempt) => {
        seen.push(r);
        if (attempt === 0) throw media400();
        return "ok";
      },
      "claude-sonnet-4",
      req,
      { registry },
    );
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages[1]!.content.some((b) => b.type === "thinking")).toBe(false);
    expect(seen[1]!.messages[1]!.content.some((b) => b.type === "text")).toBe(true);
  });

  it("rethrows the original error when retries fail or hit a non-media error", async () => {
    const registry = createMediaVerdictRegistry();
    const req = mediaRequest(["data:image/png;base64,BAD"]);
    const original = media400("original image failure");
    await expect(
      invokeModelWithMediaRetry(
        async (_r, attempt) => {
          if (attempt === 0) throw original;
          throw new Error("secondary network error");
        },
        "gpt-5",
        req,
        { registry },
      ),
    ).rejects.toBe(original);
  });
});

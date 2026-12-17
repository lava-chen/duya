import { describe, expect, it, vi } from "vitest";
import { decideOpenAI } from "../../providers/openai/decision.js";
import type { OpenAIDecisionRequest as DecisionRequest } from "../../providers/openai/decision-types.js";

const key = "private-fixture-credential";
const request: DecisionRequest = {
  model: "gpt-6-luna",
  input: "An example report takes a long time to render.",
  question: {
    name: "department",
    instructions: "Choose a department to review this report.",
    choices: [{ value: "technical", description: "Rendering or performance." }, { value: "unknown" }],
  },
};
const answer = {
  type: "choice",
  name: "department",
  choice: "technical",
  confidence: 0.87,
  probabilities: [{ value: "technical", probability: 0.95 }, { value: "unknown", probability: 0.05 }],
};

function wire(answerValue: unknown = answer) {
  return Response.json({ model: "gpt-6-luna", answers: [answerValue] });
}

describe("OpenAI Decisions", () => {
  it("uses the bounded first-party choice shape, forbids redirects, and returns only validated fields", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(wire({ ...answer, ignored: "not returned" }));
    await expect(decideOpenAI(request, { apiKey: key, fetch })).resolves.toEqual({
      type: "choice", choice: "technical", confidence: 0.87, probabilities: answer.probabilities,
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect(init).toMatchObject({
      method: "POST", redirect: "error",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init?.body as string)).toEqual({
      model: "gpt-6-luna",
      input: request.input,
      questions: [{ type: "choice", ...request.question }],
    });
  });

  it.each([
    { ...request, model: "gpt-something" },
    { ...request, input: "雨".repeat(8192) },
    { ...request, input: " " },
    { ...request, question: { ...request.question, choices: [{ value: "one" }] } },
    { ...request, question: { ...request.question, choices: [{ value: "one" }, { value: "one" }] } },
    { ...request, question: { ...request.question, choices: [{ value: "one" }, { value: "two", description: "a".repeat(513) }] } },
    { ...request, question: { ...request.question, choices: Array.from({ length: 17 }, (_, i) => ({ value: `choice-${i}` })) } },
  ])("validates input before establishing any transport", async (input) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(decideOpenAI(input as DecisionRequest, { apiKey: key, fetch })).rejects.toMatchObject({ code: "invalid_request" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { ...answer, name: "other_question" },
    { ...answer, choice: "delete_data" },
    { ...answer, confidence: 2 },
    { ...answer, probabilities: [{ value: "technical", probability: 1 }, { value: "technical", probability: 0 }] },
    { ...answer, probabilities: [{ value: "technical", probability: "0.95" }, { value: "unknown", probability: 0.05 }] },
    { ...answer, probabilities: [{ value: "technical", probability: 1 }] },
    { ...answer, probabilities: [{ value: "technical", probability: 0.8 }, { value: "unknown", probability: 0.4 }] },
    { ...answer, probabilities: [{ value: "technical", probability: 0.62 }, { value: "unknown", probability: 0.24 }] },
  ])("returns unknown for invalid selection and malformed probabilities", async (bad) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(wire(bad));
    await expect(decideOpenAI(request, { apiKey: key, fetch })).resolves.toEqual({ type: "unknown", reason: "invalid_response" });
  });

  it("does not return refusal text or provider diagnostics", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(wire({ type: "refusal", name: "department", refusal: key }));
    await expect(decideOpenAI(request, { apiKey: key, fetch })).resolves.toEqual({ type: "unknown", reason: "refused" });
  });

  it("rejects additional answers, invalid JSON and unbounded payloads", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ answers: [answer, answer] }))
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(new Response(" ".repeat(33 * 1024)));
    for (let i = 0; i < 3; i++) {
      await expect(decideOpenAI(request, { apiKey: key, fetch })).resolves.toEqual({ type: "unknown", reason: "invalid_response" });
    }
  });

  it("redacts HTTP and transport errors and does not retry either", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(key, { status: 429 }))
      .mockRejectedValueOnce(new Error(key));
    for (const code of ["upstream", "transport"]) {
      const error = await decideOpenAI(request, { apiKey: key, fetch }).catch((error: unknown) => error);
      expect(error).toMatchObject({ code });
      expect(String(error)).not.toContain(key);
      expect((error as Error).cause).toBeUndefined();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed credentials before sending", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(decideOpenAI(request, { apiKey: "injected\r\nheader", fetch })).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("honors cancellation before request and while receiving", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce((_url, init) =>
      new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error(key)), { once: true })));
    const pending = decideOpenAI(request, { apiKey: key, fetch, signal: controller.signal });
    controller.abort(key);
    await expect(pending).rejects.toMatchObject({ code: "cancelled", message: "Decision request cancelled." });
    await expect(decideOpenAI(request, { apiKey: key, fetch, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

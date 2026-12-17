"use strict";

const { join } = require("node:path");
const { homedir } = require("node:os");
const endpoint = "https://chatgpt.com/backend-api";
const providerId = "openai-codex";
const modelId = "gpt-6-luna";

async function openLunaText() {
  const [{ ModelRuntime }, { FileAccountStore }, { guidancePrompt }] = await Promise.all([
    import("@duya/ai"),
    import("@duya/client/host"),
    import("@duya/agent-live/guidance"),
  ]);
  const store = new FileAccountStore(
    process.env.DUYA_DATA_ROOT?.trim() || process.env.DUYA_DATA_DIR?.trim() || join(homedir(), ".duya"),
  );
  const accounts = (await store.list()).filter((a) => a.providerId === providerId && a.status === "ready");
  if (accounts.length !== 1) throw new Error("需要一个已登录的 Duya OpenAI Codex 账户。");
  const { accountId } = accounts[0];
  const runtime = new ModelRuntime({
    read: (id) => (id === accountId ? store.read(id) : Promise.resolve(undefined)),
    modify: async () => {
      throw new Error("Read-only account; sign in again in Duya.");
    },
    delete: async () => {
      throw new Error("Read-only account");
    },
  });
  const model = { id: "desktop-live-text", accountId, providerId, modelId, baseUrlOverride: endpoint };
  let history = [];
  return {
    async send(text, signal, frame, options = {}) {
      const user = { role: "user", content: [{ type: "text", text }] };
      const result = await runtime.complete(
        model,
        {
          messages: [
            ...history,
            frame
              ? {
                  role: "user",
                  content: [
                    { type: "text", text: options.finite ? text : guidancePrompt + "\n" + text },
                    {
                      type: "image",
                      url: "data:image/jpeg;base64," + Buffer.from(frame).toString("base64"),
                      mimeType: "image/jpeg",
                    },
                  ],
                }
              : user,
          ],
          maxTokens: 512,
          reasoningEffort: "low",
        },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]), requiredModelEndpoint: endpoint },
      );
      if (result.usage) options.usage?.push(result.usage);
      const answer = result.content
        .filter((x) => x.type === "text")
        .map((x) => x.text)
        .join("")
        .trim();
      if (!answer || signal.aborted) throw new Error("No usable answer");
      history = [...history, user, { role: "assistant", content: [{ type: "text", text: answer }] }].slice(
        -12,
      );
      return answer;
    },
  };
}

module.exports = { openLunaText };

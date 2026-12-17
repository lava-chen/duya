import { AIError, fetchResponse, responseError } from "../core/errors.js";
import {
  generatePkcePair,
  randomToken,
  safeUrl,
  validateLoopbackOrHttpsCallback,
} from "./pkce.js";
import type { OAuthStrategy } from "./types.js";

/** OpenRouter PKCE creates a user-controlled API key; no refresh token is issued. */
export function openRouterOAuth(fetchImpl: typeof fetch = fetch): OAuthStrategy {
  return {
    async login(driver, callbackUrl, signal) {
      signal?.throwIfAborted();
      const callback = validateLoopbackOrHttpsCallback(callbackUrl);
      const { verifier, challenge } = await generatePkcePair();
      // Bind each login to an unguessable callback query even on shared loopback listeners.
      callback.searchParams.set("duya_state", randomToken(24));
      const authUrl = new URL("https://openrouter.ai/auth");
      authUrl.searchParams.set("callback_url", callback.href);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      const result = safeUrl(await driver.authorize(authUrl.href, callback.href, signal));
      signal?.throwIfAborted();
      if (
        result.origin !== callback.origin ||
        result.pathname !== callback.pathname ||
        result.searchParams.get("duya_state") !== callback.searchParams.get("duya_state")
      ) {
        throw new AIError("auth_invalid", "OAuth callback did not match this login");
      }
      const code = result.searchParams.get("code");
      if (!code || result.searchParams.has("error")) {
        throw new AIError("auth_invalid", "OAuth authorization was denied");
      }
      const response = await fetchResponse(fetchImpl, "https://openrouter.ai/api/v1/auth/keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
      });
      if (!response.ok) throw await responseError(response);
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        throw new AIError("protocol_error", "OAuth key exchange returned invalid JSON");
      }
      if (
        !raw ||
        typeof raw !== "object" ||
        !("key" in raw) ||
        typeof raw.key !== "string" ||
        !raw.key
      ) {
        throw new AIError("auth_invalid", "OAuth key exchange returned an invalid credential");
      }
      return { type: "api_key", key: raw.key };
    },
  };
}

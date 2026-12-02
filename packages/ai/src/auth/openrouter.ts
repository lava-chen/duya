import { AIError, httpError } from "../errors.js";
import type { OAuthStrategy } from "./types.js";

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** OpenRouter PKCE creates a user-controlled API key; no refresh token is issued. */
export function openRouterOAuth(fetchImpl: typeof fetch = fetch): OAuthStrategy {
  return {
    async login(driver, callbackUrl, signal) {
      signal?.throwIfAborted();
      const callback = new URL(callbackUrl);
      if (callback.protocol !== "https:" && !(callback.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(callback.hostname))) {
        throw new AIError("invalid_request", "OAuth callback must use HTTPS or loopback HTTP");
      }
      const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      // Bind each login to an unguessable callback query even on shared loopback listeners.
      callback.searchParams.set("duya_state", base64url(crypto.getRandomValues(new Uint8Array(24))));
      const authUrl = new URL("https://openrouter.ai/auth");
      authUrl.searchParams.set("callback_url", callback.href);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      const result = new URL(await driver.authorize(authUrl.href, callback.href, signal));
      signal?.throwIfAborted();
      if (result.origin !== callback.origin || result.pathname !== callback.pathname ||
        result.searchParams.get("duya_state") !== callback.searchParams.get("duya_state")) {
        throw new AIError("auth_invalid", "OAuth callback did not match this login");
      }
      const code = result.searchParams.get("code");
      if (!code || result.searchParams.has("error")) throw new AIError("auth_invalid", "OAuth authorization was denied");
      const response = await fetchImpl("https://openrouter.ai/api/v1/auth/keys", {
        method: "POST", headers: { "content-type": "application/json" }, signal,
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
      });
      if (!response.ok) throw httpError(response.status);
      const raw: unknown = await response.json();
      if (!raw || typeof raw !== "object" || !("key" in raw) || typeof raw.key !== "string" || !raw.key) {
        throw new AIError("auth_invalid", "OAuth key exchange returned an invalid credential");
      }
      return { type: "api_key", key: raw.key };
    },
  };
}

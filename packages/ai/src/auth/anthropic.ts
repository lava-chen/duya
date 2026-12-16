import { AIError, fetchResponse, responseError } from "../core/errors.js";
import {
  generatePkcePair,
  randomToken,
  safeUrl,
  validateLoopbackOrHttpsCallback,
} from "./pkce.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

async function parseTokenResponse(
  response: Response,
  now: () => number,
): Promise<Extract<AuthCredential, { type: "oauth" }>> {
  if (!response.ok) throw await responseError(response);
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new AIError("protocol_error", "Anthropic OAuth token endpoint returned invalid JSON");
  }
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (
    typeof obj.access_token !== "string" ||
    !obj.access_token ||
    typeof obj.refresh_token !== "string" ||
    !obj.refresh_token ||
    typeof obj.expires_in !== "number" ||
    !Number.isFinite(obj.expires_in)
  ) {
    throw new AIError("auth_invalid", "Anthropic OAuth token response is missing required fields");
  }
  return {
    type: "oauth",
    accessToken: obj.access_token,
    refreshToken: obj.refresh_token,
    expiresAt: now() + obj.expires_in * 1000 - EXPIRY_SKEW_MS,
  };
}

/** Anthropic Claude Pro/Max PKCE S256 OAuth strategy with rotating refresh tokens. */
export function anthropicOAuth(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): OAuthStrategy {
  return {
    async login(driver, callbackUrl, signal) {
      signal?.throwIfAborted();
      const callback = validateLoopbackOrHttpsCallback(callbackUrl);
      const { verifier, challenge } = await generatePkcePair();
      const state = randomToken(24);

      const authUrl = new URL(AUTHORIZE_URL);
      authUrl.searchParams.set("code", "true");
      authUrl.searchParams.set("client_id", CLIENT_ID);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("redirect_uri", callback.href);
      authUrl.searchParams.set("scope", SCOPES);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("state", state);

      const result = safeUrl(await driver.authorize(authUrl.href, callback.href, signal));
      signal?.throwIfAborted();
      if (
        result.origin !== callback.origin ||
        result.pathname !== callback.pathname ||
        result.searchParams.get("state") !== state
      ) {
        throw new AIError("auth_invalid", "OAuth callback did not match this login");
      }
      const code = result.searchParams.get("code");
      if (!code || result.searchParams.has("error")) {
        throw new AIError("auth_invalid", "OAuth authorization was denied");
      }

      const response = await fetchResponse(fetchImpl, TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        signal,
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: CLIENT_ID,
          code,
          state,
          redirect_uri: callback.href,
          code_verifier: verifier,
        }),
      });
      return parseTokenResponse(response, now);
    },

    async refresh(credential, signal) {
      signal?.throwIfAborted();
      const response = await fetchResponse(fetchImpl, TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        signal,
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: credential.refreshToken,
        }),
      });
      return parseTokenResponse(response, now);
    },
  };
}

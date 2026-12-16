import { AIError, fetchResponse, responseError } from "../core/errors.js";
import {
  generatePkcePair,
  randomToken,
  safeUrl,
  validateLoopbackOrHttpsCallback,
} from "./pkce.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_AUTH_BASE_URL = "https://auth.openai.com";
const CODEX_AUTHORIZE_URL = `${CODEX_AUTH_BASE_URL}/oauth/authorize`;
const CODEX_TOKEN_URL = `${CODEX_AUTH_BASE_URL}/oauth/token`;
const CODEX_SCOPE = "openid profile email offline_access";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

/** Extracts `chatgpt_account_id` from an OpenAI Codex OAuth JWT without trusting unparsed payloads. */
export function extractCodexAccountId(accessToken: string): string | undefined {
  const parts = accessToken.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as Record<string, unknown>;
    const authClaim = payload?.[JWT_CLAIM_PATH];
    if (!authClaim || typeof authClaim !== "object") return undefined;
    const accountId = (authClaim as Record<string, unknown>).chatgpt_account_id;
    return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
  } catch {
    return undefined;
  }
}

async function parseTokenResponse(
  response: Response,
  now: () => number,
): Promise<Extract<AuthCredential, { type: "oauth" }>> {
  if (!response.ok) throw await responseError(response);
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new AIError("protocol_error", "Codex OAuth token endpoint returned invalid JSON");
  }
  if (!raw || typeof raw !== "object") {
    throw new AIError("auth_invalid", "Codex OAuth token response is invalid");
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.access_token !== "string" ||
    !obj.access_token ||
    typeof obj.refresh_token !== "string" ||
    !obj.refresh_token ||
    typeof obj.expires_in !== "number" ||
    !Number.isFinite(obj.expires_in)
  ) {
    throw new AIError("auth_invalid", "Codex OAuth token response is missing required fields");
  }
  return {
    type: "oauth",
    accessToken: obj.access_token,
    refreshToken: obj.refresh_token,
    expiresAt: now() + obj.expires_in * 1000,
  };
}

/**
 * OpenAI Codex (ChatGPT Plus/Pro) PKCE S256 OAuth strategy with rotating refresh tokens.
 * Browser callback listeners belong to the Host `OAuthInteractionDriver`.
 */
export function openAICodexOAuth(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): OAuthStrategy {
  return {
    async login(driver, callbackUrl, signal) {
      signal?.throwIfAborted();
      const callback = validateLoopbackOrHttpsCallback(callbackUrl);
      const { verifier, challenge } = await generatePkcePair();
      const state = randomToken(24);

      const authUrl = new URL(CODEX_AUTHORIZE_URL);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", CODEX_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", callback.href);
      authUrl.searchParams.set("scope", CODEX_SCOPE);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("id_token_add_organizations", "true");
      authUrl.searchParams.set("codex_cli_simplified_flow", "true");
      authUrl.searchParams.set("originator", "duya");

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

      const response = await fetchResponse(fetchImpl, CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        signal,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: CODEX_CLIENT_ID,
          code,
          code_verifier: verifier,
          redirect_uri: callback.href,
        }),
      });
      return parseTokenResponse(response, now);
    },

    async refresh(credential, signal) {
      signal?.throwIfAborted();
      const response = await fetchResponse(fetchImpl, CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        signal,
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: credential.refreshToken,
          client_id: CODEX_CLIENT_ID,
        }),
      });
      return parseTokenResponse(response, now);
    },
  };
}

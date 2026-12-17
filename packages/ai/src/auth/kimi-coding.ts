import { AIError, fetchResponse, responseError } from "../core/errors.js";
import { pollDeviceCodeFlow, trustedHttpsUrl } from "./device-code.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const KIMI_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const KIMI_OAUTH_HOST = "https://auth.kimi.com";

function parseKimiToken(
  raw: unknown,
  now: () => number,
): Extract<AuthCredential, { type: "oauth" }> {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (
    typeof obj.access_token !== "string" ||
    !obj.access_token ||
    typeof obj.refresh_token !== "string" ||
    !obj.refresh_token ||
    typeof obj.expires_in !== "number" ||
    !Number.isFinite(obj.expires_in)
  ) {
    throw new AIError("auth_invalid", "Kimi Code OAuth token response is missing required fields");
  }
  return {
    type: "oauth",
    accessToken: obj.access_token,
    refreshToken: obj.refresh_token,
    expiresAt: now() + obj.expires_in * 1000,
  };
}

/** Kimi Code RFC 8628 device-code OAuth strategy with refresh. */
export function kimiCodingOAuth(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): OAuthStrategy {
  return {
    async login(driver, _callbackUrl, signal) {
      signal?.throwIfAborted();
      const deviceResp = await fetchResponse(
        fetchImpl,
        `${KIMI_OAUTH_HOST}/api/oauth/device_authorization`,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          signal,
          body: new URLSearchParams({ client_id: KIMI_CLIENT_ID }),
        },
      );
      if (!deviceResp.ok) throw await responseError(deviceResp);

      let deviceRaw: unknown;
      try {
        deviceRaw = await deviceResp.json();
      } catch {
        throw new AIError("protocol_error", "Kimi Code device authorization returned invalid JSON");
      }
      const d = deviceRaw && typeof deviceRaw === "object" ? (deviceRaw as Record<string, unknown>) : {};
      const verificationUri = trustedHttpsUrl(d.verification_uri);
      const verificationUriComplete = trustedHttpsUrl(d.verification_uri_complete);
      if (typeof d.device_code !== "string" || typeof d.user_code !== "string" || !verificationUri) {
        throw new AIError("auth_invalid", "Invalid Kimi Code device authorization response");
      }

      if (driver.onDeviceCode) {
        await driver.onDeviceCode(
          {
            providerId: "kimi-coding",
            userCode: d.user_code,
            verificationUri,
            verificationUriComplete,
            intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
            expiresInSeconds: typeof d.expires_in === "number" ? d.expires_in : undefined,
          },
          signal,
        );
      }

      return pollDeviceCodeFlow<Extract<AuthCredential, { type: "oauth" }>>({
        intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
        expiresInSeconds: typeof d.expires_in === "number" ? d.expires_in : undefined,
        waitBeforeFirstPoll: true,
        signal,
        poll: async () => {
          const resp = await fetchResponse(fetchImpl, `${KIMI_OAUTH_HOST}/api/oauth/token`, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/x-www-form-urlencoded",
            },
            signal,
            body: new URLSearchParams({
              client_id: KIMI_CLIENT_ID,
              device_code: String(d.device_code),
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            }),
          });
          if (resp.status >= 500) {
            await resp.body?.cancel().catch(() => {});
            return { status: "failed", message: `Kimi Code token endpoint HTTP ${resp.status}` };
          }
          let parsed: unknown;
          try {
            parsed = await resp.json();
          } catch {
            return { status: "failed", message: "Kimi Code token endpoint returned invalid JSON" };
          }
          const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
          if (resp.ok && typeof body.access_token === "string") {
            return { status: "complete", value: parseKimiToken(body, now) };
          }
          if (body.error === "authorization_pending") return { status: "pending" };
          if (body.error === "slow_down") {
            return {
              status: "slow_down",
              intervalSeconds: typeof body.interval === "number" ? body.interval : undefined,
            };
          }
          return {
            status: "failed",
            message: typeof body.error === "string" ? `Kimi Code login failed: ${body.error}` : "Kimi Code login denied",
          };
        },
      });
    },

    async refresh(credential, signal) {
      signal?.throwIfAborted();
      const resp = await fetchResponse(fetchImpl, `${KIMI_OAUTH_HOST}/api/oauth/token`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
        body: new URLSearchParams({
          client_id: KIMI_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: credential.refreshToken,
        }),
      });
      if (!resp.ok) throw await responseError(resp);
      return parseKimiToken(await resp.json().catch(() => {
        throw new AIError("protocol_error", "Kimi Code token refresh returned invalid JSON");
      }), now);
    },
  };
}

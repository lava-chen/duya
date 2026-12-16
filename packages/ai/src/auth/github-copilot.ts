import { AIError, fetchResponse, responseError } from "../core/errors.js";
import { pollDeviceCodeFlow, trustedHttpsUrl } from "./device-code.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const GITHUB_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const GITHUB_COPILOT_HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

export function getGitHubCopilotBaseUrl(token?: string, enterpriseDomain?: string): string {
  if (token) {
    const match = token.match(/proxy-ep=([^;]+)/);
    if (match?.[1]) {
      return `https://${match[1].replace(/^proxy\./, "api.")}`;
    }
  }
  if (enterpriseDomain) return `https://copilot-api.${enterpriseDomain}`;
  return "https://api.individual.githubcopilot.com";
}

async function exchangeCopilotToken(
  githubAccessToken: string,
  domain: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Extract<AuthCredential, { type: "oauth" }>> {
  const response = await fetchResponse(
    fetchImpl,
    `https://api.${domain}/copilot_internal/v2/token`,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${githubAccessToken}`,
        ...GITHUB_COPILOT_HEADERS,
      },
      signal,
    },
  );
  if (!response.ok) throw await responseError(response);
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new AIError("protocol_error", "GitHub Copilot token endpoint returned invalid JSON");
  }
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof obj.token !== "string" || !obj.token || typeof obj.expires_at !== "number") {
    throw new AIError("auth_invalid", "GitHub Copilot token response is invalid");
  }
  return {
    type: "oauth",
    accessToken: obj.token,
    refreshToken: githubAccessToken,
    expiresAt: obj.expires_at * 1000 - EXPIRY_SKEW_MS,
  };
}

/** GitHub Copilot RFC 8628 device-code OAuth strategy + Copilot token exchange. */
export function githubCopilotOAuth(
  fetchImpl: typeof fetch = fetch,
  enterpriseDomain?: string,
): OAuthStrategy {
  const domain = enterpriseDomain?.trim() || "github.com";

  return {
    async login(driver, _callbackUrl, signal) {
      signal?.throwIfAborted();
      const deviceResp = await fetchResponse(fetchImpl, `https://${domain}/login/device/code`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": GITHUB_COPILOT_HEADERS["User-Agent"],
        },
        signal,
        body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, scope: "read:user" }),
      });
      if (!deviceResp.ok) throw await responseError(deviceResp);

      let deviceRaw: unknown;
      try {
        deviceRaw = await deviceResp.json();
      } catch {
        throw new AIError("protocol_error", "GitHub device code response returned invalid JSON");
      }
      const d = deviceRaw && typeof deviceRaw === "object" ? (deviceRaw as Record<string, unknown>) : {};
      const verificationUri = trustedHttpsUrl(d.verification_uri);
      if (
        typeof d.device_code !== "string" ||
        typeof d.user_code !== "string" ||
        !verificationUri ||
        typeof d.expires_in !== "number"
      ) {
        throw new AIError("auth_invalid", "Invalid GitHub device code response");
      }

      if (driver.onDeviceCode) {
        await driver.onDeviceCode(
          {
            providerId: "github-copilot",
            userCode: d.user_code,
            verificationUri,
            intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
            expiresInSeconds: d.expires_in,
          },
          signal,
        );
      } else {
        await driver.authorize(verificationUri, verificationUri, signal).catch(() => "");
      }

      const githubAccessToken = await pollDeviceCodeFlow<string>({
        intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
        expiresInSeconds: d.expires_in,
        waitBeforeFirstPoll: true,
        signal,
        poll: async () => {
          const resp = await fetchResponse(fetchImpl, `https://${domain}/login/oauth/access_token`, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/x-www-form-urlencoded",
              "user-agent": GITHUB_COPILOT_HEADERS["User-Agent"],
            },
            signal,
            body: new URLSearchParams({
              client_id: GITHUB_CLIENT_ID,
              device_code: String(d.device_code),
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            }),
          });
          if (!resp.ok) throw await responseError(resp);
          let parsed: unknown;
          try {
            parsed = await resp.json();
          } catch {
            return { status: "failed", message: "GitHub OAuth returned invalid JSON" };
          }
          const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
          if (typeof body.access_token === "string" && body.access_token) {
            return { status: "complete", value: body.access_token };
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
            message: typeof body.error === "string" ? `GitHub device flow failed: ${body.error}` : "GitHub login denied",
          };
        },
      });

      return exchangeCopilotToken(githubAccessToken, domain, fetchImpl, signal);
    },

    refresh(credential, signal) {
      return exchangeCopilotToken(credential.refreshToken, domain, fetchImpl, signal);
    },
  };
}

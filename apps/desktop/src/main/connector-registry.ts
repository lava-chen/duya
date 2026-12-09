import { marketplaceConnectors } from "@duya/plugin/node";
import type { RemoteMcpPreset } from "@duya/client/host";

const callback = "http://127.0.0.1:43131/mcp/oauth-callback";
const desktopMetadata = {
  url: "https://www.duya.dev/oauth/desktop-client.json",
  redirectUris: [callback],
};

export function connectorBrokerFetch(profile: { id: string; clientId: string; tokenEndpoint: string },
    direct: typeof fetch, exchange: typeof fetch = fetch): typeof fetch {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(profile.id)) throw new Error("Invalid connector broker ID.");
  const broker = "https://www.duya.dev/api/connectors/" + profile.id + "/token";
  return async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method === "GET") return direct(input, init);
    if (method !== "POST" || url !== profile.tokenEndpoint || typeof init?.body !== "string") {
      throw new Error("Unapproved connector token endpoint.");
    }
    const form = new URLSearchParams(init.body);
    if (form.getAll("client_id").length !== 1 || form.get("client_id") !== profile.clientId || form.has("client_secret")) {
      throw new Error("The credential is not for the configured connector. Sign in again.");
    }
    const grant = form.get("grant_type");
    const body = grant === "authorization_code"
      ? { grant_type: grant, code: form.get("code"), code_verifier: form.get("code_verifier") }
      : grant === "refresh_token" ? { grant_type: grant, refresh_token: form.get("refresh_token") } : null;
    if (!body) throw new Error("Unsupported connector OAuth request.");
    const deadline = AbortSignal.timeout(12_000);
    return exchange(broker, { method: "POST", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body), signal: init.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
  };
}

export async function loadDesktopConnectorPresets(dataDir: string): Promise<RemoteMcpPreset[]> {
  return (await marketplaceConnectors(dataDir)).map(({ id, name, declaration, fingerprint }) => {
    const auth = declaration.auth;
    const registration = auth.registration;
    const origins = [...new Set([new URL(declaration.url).origin, ...declaration.oauthOrigins,
      ...(registration === "broker" ? [new URL(auth.tokenEndpoint).origin] : [])])];
    return {
      id, name, fingerprint, url: declaration.url, origins, scopes: declaration.scopes,
      allowPersonalToken: false, rotatingRefreshTokens: declaration.rotatingRefreshTokens,
      clientId: registration === "registered" || registration === "broker" ? auth.clientId : undefined,
      dynamicRegistration: registration === "dcr" || registration === "auto",
      clientMetadataDocument: registration === "cimd" || registration === "auto" ? desktopMetadata : undefined,
      oauthFetch: registration === "broker" ? direct => connectorBrokerFetch({ id, ...auth }, direct) : undefined,
      probe: declaration.readOnly || declaration.readTools?.includes(declaration.probe ?? "") ? declaration.probe : undefined,
      tools: declaration.readTools,
      headers: { ...declaration.headers, ...declaration.readOnly?.headers },
      ...(!declaration.readTools ? { write: {
        version: declaration.readOnly?.writePolicyVersion ?? 1,
        headers: declaration.headers ?? {}, readOnlyTransport: Boolean(declaration.readOnly),
      } } : {}),
    };
  });
}

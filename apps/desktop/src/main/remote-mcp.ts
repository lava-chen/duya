import { createServer } from "node:http";
import { BrowserWindow, dialog, safeStorage, shell } from "electron";
import { clickUpPreset, createRemoteMcpConnections, type RemoteMcpPort } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { acquireConnectorOwner } from "./connector-owner";
import type { createKernelHost } from "./kernel-host";

import { githubBrokerFetch, inspectGithubLoopbackCallback, officialClientId } from "./github-connector";

const callbackPath = "/mcp/oauth-callback";
const completedUrl = "https://www.duya.dev/connectors/github/return";
const callbackHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer",
  "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" };
export function desktopRemoteMcp(kernel: ReturnType<typeof createKernelHost>): RemoteMcpPort & { restore(): void; shutdown(): Promise<void> } {
  let lifecycle = new AbortController();
  let prompting = false;
  async function confirmConnectorWrite(message: string, detail: string, button: string, signal?: AbortSignal): Promise<boolean> {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(win => win.isVisible() && !win.isDestroyed());
    if (prompting || !window || window.isDestroyed() || signal?.aborted || lifecycle.signal.aborted) return false;
    prompting = true;
    try {
      const active = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
      const { response } = await dialog.showMessageBox(window, {
        type: "warning", title: "Connector write permission", message, detail,
        buttons: ["Cancel", button], defaultId: 0, cancelId: 0, noLink: true, signal: active,
      });
      return response === 1 && !active.aborted;
    } finally { prompting = false; }
  }
  let releaseOwner: (() => void) | undefined;
  let running: ReturnType<typeof createRemoteMcpConnections> | undefined;
  function credentialsReady() {
    if (!safeStorage.isEncryptionAvailable() ||
      (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) {
      throw new Error("Unlock the system keyring before connecting an MCP account.");
    }
  }
  function get() {
    if (running) return running;
    const dataDir = kernel.localPluginDataDir(); // Never attach local credentials to an external Kernel.
    // The official App uses only the production broker, never a local secret.
    releaseOwner = acquireConnectorOwner(dataDir);
    try { return running = createRemoteMcpConnections({
      dataDir,
      presets: [{
        id: "github", name: "GitHub", allowPersonalToken: false, rotatingRefreshTokens: true,
        url: "https://api.githubcopilot.com/mcp/",
        origins: ["https://api.githubcopilot.com", "https://github.com", "https://api.github.com"],
        clientId: officialClientId, oauthFetch: githubBrokerFetch, scopes: ["offline_access"],
        // GitHub owns the catalog and enforces the read-only request mode.
        headers: { "X-MCP-Toolsets": "all", "X-MCP-Readonly": "true" },
        probe: "get_me",
        write: { version: 3, headers: { "X-MCP-Toolsets": "all" } },
      }, clickUpPreset],
      confirmWriteMode: (provider, account) => confirmConnectorWrite(`Enable ${provider} writes?`,
        `Account: ${account}\n${provider} controls account access. Session tool permissions still apply. Calls in read-write mode require confirmation.`, "Enable"),
      confirmSensitiveWrite: (provider, account, review, signal) => confirmConnectorWrite(
        `Confirm ${provider} tool ${review.tool}?`,
        `Account: ${account}\n\n${review.detail}`, "Confirm operation", signal),
      client: () => connectClient(kernel.localSocketPath()),
      seal: text => { credentialsReady(); return safeStorage.encryptString(text).toString("base64"); },
      unseal: binary => { credentialsReady(); return safeStorage.decryptString(Buffer.from(binary, "base64")); },
      authorize: async operation => {
        const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(180_000)]);
        signal.throwIfAborted();
        const server = createServer();
        const port = 43131; // Registered GitHub callbacks and the published Desktop CIMD share this port.
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid MCP OAuth callback port.");
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Unable to bind the OAuth callback.");
        const callbackOrigin = new URL(`http://127.0.0.1:${address.port}`);
        const redirectUri = new URL(callbackPath, callbackOrigin).href;
        let redirectIssued = false;

        try {
          return await operation({
            redirectUri,
            authorize: ({ authorizationUrl, state, issuer }, abort) => {
              const active = abort ?? signal;
              active.throwIfAborted();
              const authorization = new URL(authorizationUrl);
              const github = authorization.origin === "https://github.com";
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(new Error("MCP sign-in was cancelled or timed out."));
                active.addEventListener("abort", onAbort, { once: true });
                server.on("request", (req, res) => {
                  const checked = redirectIssued || active.aborted ? null : inspectGithubLoopbackCallback(
                    { method: req.method, host: req.headers.host, target: req.url }, new URL(redirectUri), state, issuer);
                  if (!checked) { res.writeHead(404, callbackHeaders).end(); return; }
                  redirectIssued = true; // Consume state before writing the redirect or resolving the exchange.
                  if (github) res.writeHead(303, { ...callbackHeaders, location: completedUrl }).end();
                  else res.writeHead(200, callbackHeaders).end("Return to Duya to finish connecting your account.");
                  active.removeEventListener("abort", onAbort);
                  if (checked.code) resolve({ code: checked.code, state });
                  else reject(new Error("The authorization server did not return a valid code."));
                });
                void shell.openExternal(authorizationUrl).catch(() => {
                  active.removeEventListener("abort", onAbort);
                  reject(new Error("Could not open the sign-in page."));
                });
              });
            },
          }, signal);
        } finally {
          server.close();
          server.closeAllConnections();
        }
      },
    }); } catch (error) {
      releaseOwner();
      releaseOwner = undefined;
      throw error;
    }
  }
  return {
    list: refreshPreset => get().list(refreshPreset),
    connect: input => get().connect(input),
    reconnect: (id, token) => get().reconnect(id, token),
    setWriteMode: (id, mode) => get().setWriteMode!(id, mode),
    disconnect: id => get().disconnect(id),
    restore: () => { try { void get().list().catch(() => {}); } catch { /* external Kernel */ } },
    async shutdown() {
      lifecycle.abort();
      try { await running?.shutdown(); }
      finally { running = undefined; releaseOwner?.(); releaseOwner = undefined; lifecycle = new AbortController(); }
    },
  };
}

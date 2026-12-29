import { createServer, type ServerResponse } from "node:http";
import { BrowserWindow, dialog, safeStorage, shell } from "electron";
import { createRemoteMcpConnections, type RemoteMcpPort } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { acquireConnectorOwner } from "./connector-owner";
import type { createKernelHost } from "./kernel-host";

import { githubAccess, githubInstall, inspectGithubLoopbackCallback } from "./github-connector";
import { loadDesktopConnectorPresets } from "./connector-registry";

const callbackPath = "/mcp/oauth-callback";
function githubReturn(res: ServerResponse, outcome: "connected" | "review" | "failed") {
  // Never forward the authorization code, account, or state to the landing page.
  res.writeHead(303, { ...callbackHeaders, location: "https://www.duya.dev/connectors/github/return#" + outcome }).end();
}

function returnToDesktop() {
  const window = BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && !win.getParentWindow());
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
const callbackHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer",
  "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" };
export function desktopRemoteMcp(kernel: ReturnType<typeof createKernelHost>): RemoteMcpPort & { toolResources(): Promise<string[]>; restore(): void; shutdown(): Promise<void> } {
  let lifecycle = new AbortController();
  let prompting = false;
  const waiting = new Map<string, AbortController>();
  function stopWaiting(id: string) {
    waiting.get(id)?.abort();
    waiting.delete(id);
  }
  function watchInstallation(id: string, get: Parameters<typeof githubAccess>[0]) {
    stopWaiting(id);
    const controller = new AbortController();
    waiting.set(id, controller);
    const signal = AbortSignal.any([controller.signal, lifecycle.signal, AbortSignal.timeout(300_000)]);
    let delay = 2500;
    const check = async () => {
      if (signal.aborted) return;
      const status = await githubAccess(get, signal);
      if (signal.aborted) return;
      if (status === "installed") {
        stopWaiting(id);
        returnToDesktop();
      } else {
        delay = Math.min(12000, delay + 1500);
        timer = setTimeout(check, delay);
      }
    };
    let timer = setTimeout(check, delay);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      if (waiting.get(id) === controller) waiting.delete(id);
    }, { once: true });
  }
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
    // Connector credentials remain in the single trusted Desktop Host.
    releaseOwner = acquireConnectorOwner(dataDir);
    try { return running = createRemoteMcpConnections({
      dataDir,
      loadPresets: () => loadDesktopConnectorPresets(dataDir),
      confirmWriteMode: (provider, account) => confirmConnectorWrite(`Enable ${provider} writes?`,
        `Account: ${account}\n${provider} controls account access. Session tool permissions still apply. Calls in read-write mode require confirmation.`, "Enable"),
      confirmSensitiveWrite: (provider, account, review, signal) => confirmConnectorWrite(
        `Confirm ${provider} tool ${review.tool}?`,
        `Account: ${account}\n\n${review.detail}`, "Confirm operation", signal),
      client: () => connectClient(kernel.localSocketPath()),
      seal: text => { credentialsReady(); return safeStorage.encryptString(text).toString("base64"); },
      unseal: binary => { credentialsReady(); return safeStorage.decryptString(Buffer.from(binary, "base64")); },
      authorize: async (operation, account) => {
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
        const browser: { response?: ServerResponse } = {};

        try {
          const result = await operation({
            redirectUri,
            authorize: ({ authorizationUrl, state, issuer }, abort) => {
              const active = abort ?? signal;
              active.throwIfAborted();
              const authorization = new URL(authorizationUrl);
              const github = authorization.origin === "https://github.com" && account.preset.id === "github"
                && account.preset.clientId === "Iv23liBK49Tafsp70umv" && account.preset.url === "https://api.githubcopilot.com/mcp/";
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(new Error("MCP sign-in was cancelled or timed out."));
                active.addEventListener("abort", onAbort, { once: true });
                server.on("request", (req, res) => {
                  const checked = redirectIssued || active.aborted ? null : inspectGithubLoopbackCallback(
                    { method: req.method, host: req.headers.host, target: req.url }, new URL(redirectUri), state, issuer);
                  if (!checked) { res.writeHead(404, callbackHeaders).end(); return; }
                  redirectIssued = true; // Consume state before writing the redirect or resolving the exchange.
                  if (github) browser.response = res;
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
          if (browser.response) {
            stopWaiting(account.id);
            const access = await githubAccess(account.get, signal);
            if (access === "choose" && !lifecycle.signal.aborted) {
              browser.response.writeHead(303, { ...callbackHeaders, location: githubInstall }).end();
              watchInstallation(account.id, account.get);
            } else {
              githubReturn(browser.response, access === "installed" ? "connected" : "review");
              returnToDesktop();
            }
          }
          return result;
        } catch (error) {
          if (browser.response && !browser.response.headersSent) {
            githubReturn(browser.response, "failed");
            returnToDesktop();
          }
          throw error;
        } finally {
          server.close();
          const cleanup = setTimeout(() => server.closeAllConnections(), 2000);
          cleanup.unref();
          server.once("close", () => clearTimeout(cleanup));
        }
      },
    }); } catch (error) {
      releaseOwner();
      releaseOwner = undefined;
      throw error;
    }
  }
  return {
    toolResources: async () => get().toolResources(),
    list: refreshPreset => get().list(refreshPreset),
    connect: input => get().connect(input),
    reconnect: (id, token) => get().reconnect(id, token),
    setWriteMode: (id, mode) => get().setWriteMode!(id, mode),
    disconnect: id => { stopWaiting(id); return get().disconnect(id); },
    restore: () => { try { void get().list().catch(() => {}); } catch { /* external Kernel */ } },
    async shutdown() {
      lifecycle.abort();
      try { await running?.shutdown(); }
      finally { running = undefined; releaseOwner?.(); releaseOwner = undefined; lifecycle = new AbortController(); }
    },
  };
}

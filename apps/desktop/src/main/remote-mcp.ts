import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { BrowserWindow, dialog, safeStorage, shell } from "electron";
import { clickUpPreset, createRemoteMcpConnections, type RemoteMcpPort } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { acquireConnectorOwner } from "./connector-owner";
import type { createKernelHost } from "./kernel-host";

import { githubBrokerFetch, githubInstallationStart, inspectGithubInstallationCallback, inspectGithubLoopbackCallback, officialClientId } from "./github-connector";

const callbackPath = "/mcp/oauth-callback";
const completedUrl = "https://www.duya.dev/connectors/github/return";
const callbackHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer",
  "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" };
export function desktopRemoteMcp(kernel: ReturnType<typeof createKernelHost>): RemoteMcpPort & { restore(): void; shutdown(): Promise<void> } {
  let lifecycle = new AbortController();
  let prompting = false;
  async function confirmGitHubWrite(message: string, detail: string, button: string, signal?: AbortSignal): Promise<boolean> {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(win => win.isVisible() && !win.isDestroyed());
    if (prompting || !window || window.isDestroyed() || signal?.aborted || lifecycle.signal.aborted) return false;
    prompting = true;
    try {
      const active = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
      const { response } = await dialog.showMessageBox(window, {
        type: "warning", title: "GitHub write permission", message, detail,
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
    // The installation pilot is not enabled in normal Desktop launches.
    const officialPilot = process.env.DUYA_GITHUB_INSTALLATION_PILOT === "1";
    const installationSlug = "duya-github-connector";
    releaseOwner = acquireConnectorOwner(dataDir);
    try { return running = createRemoteMcpConnections({
      dataDir,
      presets: [{
        id: "github", allowPersonalToken: false, url: "https://api.githubcopilot.com/mcp/",
        origins: ["https://api.githubcopilot.com", "https://github.com", "https://api.github.com"],
        clientId: officialClientId, oauthFetch: githubBrokerFetch, scopes: ["offline_access"],
        headers: { "X-MCP-Readonly": "true" },
        // Do not rely on server-supplied readOnlyHint or expose arbitrary commands.
        tools: ["get_me", "get_file_contents", "get_commit", "list_commits", "list_branches",
          "issue_read", "list_issues", "search_issues", "pull_request_read", "list_pull_requests",
          "search_pull_requests", "search_repositories", "search_code", "get_repository_tree", "list_tags", "get_tag",
          "list_releases", "get_latest_release", "get_release_by_tag", "actions_list", "actions_get",
          "list_discussions", "get_discussion", "get_discussion_comments", "list_discussion_categories",
          "projects_list", "projects_get"],
        probe: "get_me",
      }, clickUpPreset],
      githubWriteApproval: {
        installationSlug,
        ...(officialPilot ? { tools: ["issue_write", "add_issue_comment"], requireIssueOnly: true } : {
          tools: ["issue_write", "add_issue_comment", "create_branch", "create_or_update_file", "push_files",
            "create_pull_request", "pull_request_review_write", "merge_pull_request", "actions_run_trigger", "discussion_comment_write"],
          remoteToolsets: ["default", "repos", "issues", "pull_requests", "actions", "discussions", "projects"],
          policyVersion: 2,
        }),
        selectAtEnable: !officialPilot,
        approveEnable: account => confirmGitHubWrite("Enable GitHub repository writes?",
          `Account: ${account}\nOnly reviewed tools and selected repositories are eligible. Duya asks before each write.`, "Enable"),
        approve: (account, review, signal) => confirmGitHubWrite(
          review.highImpact ? `Confirm a high-impact GitHub operation in ${review.repository}?`
            : `Approve a GitHub write to ${review.repository}?`,
          `Account: ${account}\n\n${review.detail}`, review.highImpact ? "Confirm operation" : "Approve once", signal),
      },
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
        let installationId: number | undefined;
        const setupUrl = new URL("/mcp/github-installation", callbackOrigin);

        try {
          return await operation({
            redirectUri,
            githubInstallationId: () => installationId,
            authorize: ({ authorizationUrl, state, issuer }, abort) => {
              const active = abort ?? signal;
              active.throwIfAborted();
              const authorization = new URL(authorizationUrl);
              const github = authorization.origin === "https://github.com";
              const setupState = github && officialPilot ? randomBytes(32).toString("base64url") : undefined;
              const browserUrl = setupState && installationSlug ? githubInstallationStart(installationSlug, setupState).href : authorizationUrl;
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(new Error("MCP sign-in was cancelled or timed out."));
                active.addEventListener("abort", onAbort, { once: true });
                server.on("request", (req, res) => {
                  if (setupState && !installationId && !active.aborted) {
                    const id = inspectGithubInstallationCallback(
                      { method: req.method, host: req.headers.host, target: req.url }, setupUrl, setupState);
                    if (id) {
                      installationId = id;
                      res.writeHead(303, { ...callbackHeaders, location: authorizationUrl }).end();
                      return;
                    }
                    res.writeHead(404, callbackHeaders).end();
                    return;
                  }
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
                void shell.openExternal(browserUrl).catch(() => {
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
    list: () => get().list(),
    connect: input => get().connect(input),
    reconnect: (id, token) => get().reconnect(id, token),
    setGitHubMode: (id, mode) => get().setGitHubMode!(id, mode),
    disconnect: id => get().disconnect(id),
    restore: () => { try { void get().list().catch(() => {}); } catch { /* external Kernel */ } },
    async shutdown() {
      lifecycle.abort();
      try { await running?.shutdown(); }
      finally { running = undefined; releaseOwner?.(); releaseOwner = undefined; lifecycle = new AbortController(); }
    },
  };
}

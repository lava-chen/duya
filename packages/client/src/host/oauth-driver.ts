import { spawn } from "node:child_process";
import http from "node:http";
import type { OAuthDeviceCodeInfo, OAuthInteractionDriver } from "@duya/ai/auth";

export interface LoopbackOAuthDriverOptions {
  /** Called when an authorization URL is ready (e.g., to surface in TUI notice). */
  onAuthUrl?: (url: string, callbackUrl: string) => void;
  /** Called when a device-code provider issues a user code & verification URI. */
  onDeviceCode?: (info: OAuthDeviceCodeInfo) => void;
  /** Optional manual input race (e.g., pasted redirect URL or `code#state`). */
  waitForManualInput?: (callbackUrl: string, signal?: AbortSignal) => Promise<string>;
  /** Attempt to open the system browser automatically. Defaults to true. */
  openBrowser?: boolean;
  /** Preferred loopback port (0 for ephemeral). */
  port?: number;
  /** Timeout waiting for browser callback in ms. Defaults to 5 minutes. */
  timeoutMs?: number;
}

function tryOpenBrowser(url: string): void {
  try {
    const cmd =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // Non-fatal: caller surfaces the URL directly when a browser cannot be launched.
  }
}

function renderHtml(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem"><h2>${title}</h2><p>${message}</p></body></html>`;
}

/**
 * Node Host loopback HTTP callback + device-code OAuth interaction driver.
 */
export function createLoopbackOAuthDriver(
  options: LoopbackOAuthDriverOptions = {},
): OAuthInteractionDriver {
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  return {
    async authorize(url: string, callbackUrl: string, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted();
      const targetCallback = new URL(callbackUrl);
      const listenPort = options.port ?? (Number(targetCallback.port) || 0);
      const host = targetCallback.hostname === "localhost" ? "127.0.0.1" : targetCallback.hostname;

      let resolveCallback!: (href: string) => void;
      let rejectCallback!: (err: Error) => void;
      const callbackPromise = new Promise<string>((resolve, reject) => {
        resolveCallback = resolve;
        rejectCallback = reject;
      });

      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url || "/", `${targetCallback.protocol}//${targetCallback.host}`);
        if (reqUrl.pathname !== targetCallback.pathname) {
          res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
          res.end(renderHtml("Not Found", "OAuth callback route not found."));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderHtml("Duya Login Complete", "Authentication received. You can close this tab."));
        resolveCallback(reqUrl.href);
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });

      const timer = setTimeout(() => {
        rejectCallback(new Error("Timed out waiting for OAuth callback"));
      }, timeoutMs);
      const onAbort = () => rejectCallback(new Error("OAuth login aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        options.onAuthUrl?.(url, callbackUrl);
        if (options.openBrowser !== false) {
          tryOpenBrowser(url);
        }
        if (options.waitForManualInput) {
          return await Promise.race([
            callbackPromise,
            options.waitForManualInput(callbackUrl, signal),
          ]);
        }
        return await callbackPromise;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        server.close();
        server.closeAllConnections?.();
      }
    },

    async onDeviceCode(info: OAuthDeviceCodeInfo): Promise<void> {
      options.onDeviceCode?.(info);
      if (options.openBrowser !== false) {
        tryOpenBrowser(info.verificationUriComplete ?? info.verificationUri);
      }
    },
  };
}

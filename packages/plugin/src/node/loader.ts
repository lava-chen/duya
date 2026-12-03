import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ThemeTokensFileSchema, type ThemeTokensFile } from "../manifest.js";
import type {
  ActivationDiagnostic,
  ClientActivationPayload,
  ClientActivationTheme,
  ClientActivationUiExtension,
  ResolvedSandboxPluginPayload,
  ResolvedThemePayload,
  ResolvedTrustedExtensionPayload,
} from "../plan.js";
import {
  buildClientActivationPlanFromDisk,
  computeFileIntegrity,
  type BuildActivationPlanFromDiskOptions,
} from "./fs-discovery.js";

const DEFAULT_MAX_THEME_BYTES = 512 * 1024;
const DEFAULT_MAX_SANDBOX_HTML_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TRUSTED_ENTRY_BYTES = 5 * 1024 * 1024;

export function loadDeclarativeThemeTokens(tokensPath: string): ThemeTokensFile {
  const raw: unknown = JSON.parse(readFileSync(tokensPath, "utf8"));
  return ThemeTokensFileSchema.parse(raw);
}

/**
 * Loads an explicitly trusted ESM plugin entry after verifying its SHA-256 integrity
 * matches the hash captured when the activation plan was built.
 */
export async function loadTrustedModule(
  entryPath: string,
  expectedIntegrity?: string,
): Promise<Record<string, unknown>> {
  if (expectedIntegrity) {
    const actualIntegrity = computeFileIntegrity(entryPath);
    if (actualIntegrity !== expectedIntegrity) {
      throw new Error(
        `Plugin entry integrity mismatch for ${entryPath}: expected ${expectedIntegrity}, got ${actualIntegrity}`,
      );
    }
  }
  return (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
}

export interface ResolveActivationPayloadFromDiskOptions
  extends BuildActivationPlanFromDiskOptions {
  readonly maxThemeBytes?: number;
  readonly maxSandboxHtmlBytes?: number;
  readonly maxTrustedEntryBytes?: number;
  readonly resolveTrustedAssetUrl?: (ext: ClientActivationUiExtension) => string | null;
}

function readBoundedRegularFile(
  absPath: string,
  maxBytes: number,
): { ok: true; content: Buffer } | { ok: false; reason: "not_file" | "too_large" | "read_error"; message: string } {
  try {
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      return { ok: false, reason: "not_file", message: "Target is not a regular file." };
    }
    if (stats.size > maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        message: `File size ${stats.size} exceeds limit of ${maxBytes} bytes.`,
      };
    }
    const content = readFileSync(absPath);
    if (content.byteLength > maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        message: `File size ${content.byteLength} exceeds limit of ${maxBytes} bytes.`,
      };
    }
    return { ok: true, content };
  } catch (error) {
    return {
      ok: false,
      reason: "read_error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function computeBufferIntegrity(buf: Buffer): string {
  return `sha256-${createHash("sha256").update(buf).digest("base64")}`;
}

/**
 * Discovers plugins on disk, resolves the `ClientActivationPlan`, and safely
 * materializes declarative themes and integrity-checked `sandbox-iframe` HTML
 * without leaking host filesystem paths to browser/renderer clients.
 */
export function resolveActivationPayloadFromDisk(
  options: ResolveActivationPayloadFromDiskOptions,
): ClientActivationPayload {
  const maxThemeBytes = options.maxThemeBytes ?? DEFAULT_MAX_THEME_BYTES;
  const maxSandboxHtmlBytes = options.maxSandboxHtmlBytes ?? DEFAULT_MAX_SANDBOX_HTML_BYTES;
  const maxTrustedEntryBytes = options.maxTrustedEntryBytes ?? DEFAULT_MAX_TRUSTED_ENTRY_BYTES;

  const discovered = buildClientActivationPlanFromDisk(options);
  const diagnostics: ActivationDiagnostic[] = [...discovered.diagnostics];

  const resolvedThemes: ResolvedThemePayload[] = [];
  const sanitizedThemes: ClientActivationTheme[] = [];

  for (const theme of discovered.plan.themes ?? []) {
    const fileResult = readBoundedRegularFile(theme.tokensPath, maxThemeBytes);
    if (!fileResult.ok) {
      diagnostics.push({
        level: "warn",
        pluginId: theme.pluginId,
        code: fileResult.reason === "too_large" ? "THEME_TOO_LARGE" : "THEME_LOAD_FAILED",
        message: `Skipped theme "${theme.themeId ?? "default"}" for "${theme.pluginId}": ${fileResult.message}`,
      });
      continue;
    }

    try {
      const raw: unknown = JSON.parse(fileResult.content.toString("utf8"));
      const tokens = ThemeTokensFileSchema.parse(raw);
      resolvedThemes.push({
        pluginId: theme.pluginId,
        ...(theme.themeId ? { themeId: theme.themeId } : {}),
        tokens,
      });
      sanitizedThemes.push({
        pluginId: theme.pluginId,
        version: theme.version,
        ...(theme.themeId ? { themeId: theme.themeId } : {}),
        tokensPath: `plugin://${encodeURIComponent(theme.pluginId)}/themes/${encodeURIComponent(theme.themeId ?? "default")}`,
      });
    } catch (error) {
      diagnostics.push({
        level: "warn",
        pluginId: theme.pluginId,
        code: "INVALID_THEME_TOKENS",
        message: `Invalid theme tokens for "${theme.pluginId}": ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const sandboxPlugins: ResolvedSandboxPluginPayload[] = [];
  const trustedExtensions: ResolvedTrustedExtensionPayload[] = [];
  const sanitizedUiExtensions: ClientActivationUiExtension[] = [];

  for (const ext of discovered.plan.uiExtensions ?? []) {
    if (ext.trustTier === "sandbox-iframe") {
      if (!ext.integrity) {
        diagnostics.push({
          level: "error",
          pluginId: ext.pluginId,
          code: "MISSING_INTEGRITY",
          message: `Skipped sandbox-iframe plugin "${ext.pluginId}": missing integrity digest.`,
        });
        continue;
      }
      const fileResult = readBoundedRegularFile(ext.entry, maxSandboxHtmlBytes);
      if (!fileResult.ok) {
        diagnostics.push({
          level: "warn",
          pluginId: ext.pluginId,
          code: fileResult.reason === "too_large" ? "SANDBOX_HTML_TOO_LARGE" : "SANDBOX_LOAD_FAILED",
          message: `Skipped sandbox-iframe plugin "${ext.pluginId}": ${fileResult.message}`,
        });
        continue;
      }
      const actualIntegrity = computeBufferIntegrity(fileResult.content);
      if (actualIntegrity !== ext.integrity) {
        diagnostics.push({
          level: "error",
          pluginId: ext.pluginId,
          code: "INTEGRITY_MISMATCH",
          message: `Integrity check failed for sandbox-iframe plugin "${ext.pluginId}".`,
        });
        continue;
      }

      sandboxPlugins.push({
        pluginId: ext.pluginId,
        html: fileResult.content.toString("utf8"),
      });
      sanitizedUiExtensions.push({
        pluginId: ext.pluginId,
        version: ext.version,
        trustTier: ext.trustTier,
        entry: `sandbox://${encodeURIComponent(ext.pluginId)}`,
        integrity: ext.integrity,
      });
      continue;
    }

    if (ext.trustTier === "in-process-trusted") {
      if (!ext.integrity) {
        diagnostics.push({
          level: "error",
          pluginId: ext.pluginId,
          code: "MISSING_INTEGRITY",
          message: `Skipped trusted plugin "${ext.pluginId}": missing integrity digest.`,
        });
        continue;
      }
      const fileResult = readBoundedRegularFile(ext.entry, maxTrustedEntryBytes);
      if (!fileResult.ok) {
        diagnostics.push({
          level: "warn",
          pluginId: ext.pluginId,
          code: fileResult.reason === "too_large" ? "TRUSTED_ENTRY_TOO_LARGE" : "TRUSTED_LOAD_FAILED",
          message: `Skipped trusted plugin "${ext.pluginId}": ${fileResult.message}`,
        });
        continue;
      }
      const actualIntegrity = computeBufferIntegrity(fileResult.content);
      if (actualIntegrity !== ext.integrity) {
        diagnostics.push({
          level: "error",
          pluginId: ext.pluginId,
          code: "INTEGRITY_MISMATCH",
          message: `Integrity check failed for trusted plugin "${ext.pluginId}".`,
        });
        continue;
      }

      const entryUrl = options.resolveTrustedAssetUrl?.(ext) ?? null;
      if (!entryUrl) {
        diagnostics.push({
          level: "warn",
          pluginId: ext.pluginId,
          code: "TRUSTED_ASSET_URL_UNAVAILABLE",
          message: `Trusted in-process plugin "${ext.pluginId}" has no exposed asset URL for target "${options.target}".`,
        });
        continue;
      }

      trustedExtensions.push({
        pluginId: ext.pluginId,
        version: ext.version,
        entryUrl,
        integrity: ext.integrity,
      });
      sanitizedUiExtensions.push({
        pluginId: ext.pluginId,
        version: ext.version,
        trustTier: ext.trustTier,
        entry: entryUrl,
        integrity: ext.integrity,
      });
      continue;
    }

    sanitizedUiExtensions.push({
      pluginId: ext.pluginId,
      version: ext.version,
      trustTier: ext.trustTier,
      entry: `declarative://${encodeURIComponent(ext.pluginId)}`,
      ...(ext.integrity ? { integrity: ext.integrity } : {}),
    });
  }

  const { harnesses: _harnesses, ...planWithoutHarnesses } = discovered.plan;
  return {
    plan: {
      ...planWithoutHarnesses,
      themes: sanitizedThemes,
      uiExtensions: sanitizedUiExtensions,
    },
    resolvedThemes,
    sandboxPlugins,
    ...(trustedExtensions.length > 0 ? { trustedExtensions } : {}),
    diagnostics,
  };
}

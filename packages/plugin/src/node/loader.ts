import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ThemeTokensFileSchema, type ThemeTokensFile } from "../manifest.js";
import { computeFileIntegrity } from "./fs-discovery.js";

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

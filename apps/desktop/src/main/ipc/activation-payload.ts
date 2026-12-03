import { z } from 'zod';
import type { ClientActivationPayload } from '@duya/plugin';
import { resolveActivationPayloadFromDisk } from '@duya/plugin/node';

export const ActivationPayloadQuerySchema = z
  .object({
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .refine((v) => !v.includes('\0'), 'cwd must not contain NUL')
      .optional(),
  })
  .optional();

/**
 * Resolves the Desktop `ClientActivationPayload` from disk (`<dataDir>/plugins`
 * and optional `<cwd>/.duya/plugins`), verifying integrity and path containment.
 */
export function resolveDesktopActivationPayload(options: {
  dataDir: string;
  cwd?: string;
}): ClientActivationPayload {
  return resolveActivationPayloadFromDisk({
    target: 'desktop',
    dataDir: options.dataDir,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
}

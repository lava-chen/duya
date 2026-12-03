import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseClientActivationPayload } from '@duya/plugin';
import {
  ActivationPayloadQuerySchema,
  resolveDesktopActivationPayload,
} from '../activation-payload';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('getDesktopActivationPayload', () => {
  it('resolves desktop target plugins, themes, and sandbox-iframe HTML without host path leaks', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'duya-desktop-act-'));
    tempDirs.push(dataDir);

    const pluginDir = path.join(dataDir, 'plugins', 'desktop-ext');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'duya-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'desktop.sample',
        version: '1.0.0',
        contributes: {
          themes: [{ id: 'slate', tokens: './slate.json' }],
          ui: { entry: './view.html', targets: ['desktop'], trustTier: 'sandbox-iframe' },
        },
      }),
    );
    await fs.writeFile(path.join(pluginDir, 'slate.json'), JSON.stringify({ accent: '#3366ff' }));
    await fs.writeFile(path.join(pluginDir, 'view.html'), '<main>Desktop Sandbox</main>');

    const untrustedDir = path.join(dataDir, 'plugins', 'untrusted-ext');
    await fs.mkdir(untrustedDir, { recursive: true });
    await fs.writeFile(
      path.join(untrustedDir, 'duya-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'desktop.untrusted',
        version: '1.0.0',
        contributes: {
          ui: { entry: './mod.mjs', targets: ['desktop'], trustTier: 'in-process-trusted' },
        },
      }),
    );
    await fs.writeFile(path.join(untrustedDir, 'mod.mjs'), 'export default {};\n');

    const payload = parseClientActivationPayload(resolveDesktopActivationPayload({ dataDir }));
    expect(payload.plan.target).toBe('desktop');
    expect(payload.resolvedThemes).toHaveLength(1);
    expect(payload.sandboxPlugins).toEqual([
      { pluginId: 'desktop.sample', html: '<main>Desktop Sandbox</main>' },
    ]);
    expect(payload.diagnostics.some((d) => d.code === 'UNTRUSTED_IN_PROCESS')).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(dataDir);
    expect(ActivationPayloadQuerySchema.safeParse({ cwd: '/tmp/ws' }).success).toBe(true);
    expect(ActivationPayloadQuerySchema.safeParse({ cwd: 'bad\0path' }).success).toBe(false);
  });
});

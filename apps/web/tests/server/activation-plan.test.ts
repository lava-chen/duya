import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@duya/agent-protocol', () => ({
  CURRENT_HOST_DECLARATION: {},
  isPermissionPolicyMode: () => false,
}));
vi.mock('@duya/host/http-client', () => ({
  HostSessionHttpClient: class {},
  HostSessionHttpError: class extends Error {
    status = 500;
    code = 'host_error';
  },
}));
import { parseClientActivationPayload } from '@duya/plugin';
import {
  bootUiWorkbench,
  UiExtensionProvider,
  UiShellHost,
} from '@duya/ui/runtime';
import { createWebBff, type WebBffHandle } from '../../src/server/web-bff.js';

const HOST_TOKEN = 'activation-plan-test-token';
const roots: string[] = [];
const bffs: WebBffHandle[] = [];

afterEach(async () => {
  for (const bff of bffs.splice(0)) await bff.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function startTestBffWithPlugins(pluginDataDir: string): Promise<WebBffHandle> {
  const bff = await createWebBff({
    hostOrigin: 'http://127.0.0.1:1',
    hostToken: HOST_TOKEN,
    pluginDataDir,
  });
  bffs.push(bff);
  return bff;
}

describe('GET /api/activation-plan end-to-end', () => {
  it('discovers disk plugins, blocks untrusted in-process, and mounts theme + sandbox iframe in UiShellHost', async () => {
    const pluginDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'duya-web-plugins-'));
    roots.push(pluginDataDir);

    const themeDir = path.join(pluginDataDir, 'plugins', 'acme-theme');
    const sandboxDir = path.join(pluginDataDir, 'plugins', 'acme-sandbox');
    const untrustedDir = path.join(pluginDataDir, 'plugins', 'untrusted-inproc');
    await fs.mkdir(themeDir, { recursive: true });
    await fs.mkdir(sandboxDir, { recursive: true });
    await fs.mkdir(untrustedDir, { recursive: true });

    await fs.writeFile(
      path.join(themeDir, 'duya-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'acme.theme',
        version: '1.0.0',
        contributes: {
          themes: [{ id: 'ocean', tokens: './ocean.json' }],
        },
      }),
    );
    await fs.writeFile(
      path.join(themeDir, 'ocean.json'),
      JSON.stringify({
        accent: '#00aaff',
        'dark.--surface-card': '#0c1824',
      }),
    );

    await fs.writeFile(
      path.join(sandboxDir, 'duya-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'acme.sandbox',
        version: '1.0.0',
        contributes: {
          ui: {
            entry: './panel.html',
            targets: ['web', 'desktop'],
            trustTier: 'sandbox-iframe',
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(sandboxDir, 'panel.html'),
      '<div id="widget">Sandbox Panel Ready</div>',
    );

    await fs.writeFile(
      path.join(untrustedDir, 'duya-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'evil.untrusted',
        version: '1.0.0',
        contributes: {
          ui: {
            entry: './evil.mjs',
            targets: ['web'],
            trustTier: 'in-process-trusted',
          },
        },
      }),
    );
    await fs.writeFile(path.join(untrustedDir, 'evil.mjs'), 'export default {};\n');

    await fs.writeFile(
      path.join(pluginDataDir, 'plugins.json'),
      JSON.stringify({
        bindings: { theme: 'ocean' },
      }),
    );

    const bff = await startTestBffWithPlugins(pluginDataDir);

    // Reject unexpected query parameters
    const badRes = await fetch(`${bff.origin}/api/activation-plan?unexpected=1`);
    expect(badRes.status).toBe(400);

    const res = await fetch(`${bff.origin}/api/activation-plan`);
    expect(res.status).toBe(200);
    const rawJson: unknown = await res.json();

    // Ensure no host absolute paths leak to browser
    expect(JSON.stringify(rawJson)).not.toContain(pluginDataDir);

    const payload = parseClientActivationPayload(rawJson);
    expect(payload.plan.target).toBe('web');
    expect(payload.resolvedThemes).toHaveLength(1);
    expect(payload.sandboxPlugins).toHaveLength(1);
    expect(payload.diagnostics.some((d) => d.code === 'UNTRUSTED_IN_PROCESS')).toBe(true);
    expect(payload.plan.uiExtensions?.some((e) => e.pluginId === 'evil.untrusted')).toBe(false);

    // Feed into activateUi + UiExtensionProvider + UiShellHost
    const activated = bootUiWorkbench(payload);
    const cssVars = activated.getThemeCssVariables('dark');
    expect(cssVars['--accent']).toBe('#00aaff');
    expect(cssVars['--surface-card']).toBe('#0c1824');

    // Verify sandbox panel page is registered and renders a sandboxed iframe without allow-same-origin
    const panelPage = activated.registry.resolvePanelPage('plugin:acme.sandbox');
    expect(panelPage).not.toBeNull();
    const panelMarkup = renderToStaticMarkup(
      panelPage!.render(
        { id: 'tab-1', pageId: 'plugin:acme.sandbox', title: 'acme.sandbox' },
        {
          theme: 'dark',
          rawMode: false,
          activeActorId: null,
          activeProjection: null,
          openPanel: () => {},
          closePanel: () => {},
        },
      ) as React.ReactElement,
    );
    expect(panelMarkup).toContain('data-duya-sandbox-plugin="acme.sandbox"');
    expect(panelMarkup).toContain('sandbox="allow-scripts"');
    expect(panelMarkup).not.toContain('allow-same-origin');
    expect(panelMarkup).toContain('Sandbox Panel Ready');

    // Verify UiExtensionProvider + UiShellHost mounts cleanly
    const shellMarkup = renderToStaticMarkup(
      React.createElement(
        UiExtensionProvider,
        { activated, theme: 'dark' },
        React.createElement(UiShellHost, { activated, theme: 'dark' }),
      ),
    );
    expect(shellMarkup.length).toBeGreaterThan(0);
  });
});

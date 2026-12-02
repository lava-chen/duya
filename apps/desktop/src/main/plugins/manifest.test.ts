// apps/desktop/src/main/plugins/manifest.test.ts
// Plan: plugin-config-simplification — tests for the minimal
// `.duya-plugin/plugin.json` reader + legacy v1/v2 compat + lenient
// fallback.
//
// Covers `readPluginManifest` for:
// - Minimal `.duya-plugin/plugin.json` resolves capabilities from disk
// - v1/v2 root `plugin.json` parse unchanged (marketplace compat)
// - Unsupported schemaVersion is rejected
// - `readPluginManifestLenient` degrades gracefully (never throws)

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Mock electron so the manifest module can be imported in a plain
// vitest environment. `manifest.ts` does not import electron directly,
// but its sibling `catalog.ts` does — keeping the mock avoids accidental
// transitive failures.
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp/duya-test',
  },
}));

import { readPluginManifest, readPluginManifestLenient } from './manifest.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'duya-manifest-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------
// Minimal `.duya-plugin/plugin.json` — the new builtin shape
// ----------------------------------------------------------------------------

describe('readPluginManifest — minimal .duya-plugin/plugin.json', () => {
  it('preserves multiple namespaced App definitions and validates package entries', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    mkdirSync(join(dir, 'apps', 'dashboard'), { recursive: true });
    mkdirSync(join(dir, 'apps', 'reports'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'dashboard', 'index.html'), '<main>Dashboard</main>');
    writeFileSync(join(dir, 'apps', 'reports', 'index.html'), '<main>Reports</main>');
    writeFileSync(join(dir, '.app.json'), JSON.stringify({ apps: [{ id: 'github' }] }));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'multi-app-plugin',
        extensions: {
          'com.duya.client': {
            apps: [
              {
                appId: 'dashboard',
                entry: 'apps/dashboard/index.html',
                requiredCapabilities: ['future.capability'],
                stateSchemaVersion: 1,
              },
              {
                appId: 'reports',
                entry: 'apps/reports/index.html',
                requiredCapabilities: [],
                stateSchemaVersion: 2,
              },
            ],
          },
        },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.apps).toEqual([
      {
        appId: 'dashboard',
        entry: 'apps/dashboard/index.html',
        requiredCapabilities: ['future.capability'],
        stateSchemaVersion: 1,
      },
      {
        appId: 'reports',
        entry: 'apps/reports/index.html',
        requiredCapabilities: [],
        stateSchemaVersion: 2,
      },
    ]);
    expect(manifest.components?.appConnections).toEqual(['github']);
  });

  it('rejects duplicate App ids and invalid declarations', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    mkdirSync(join(dir, 'apps'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'index.html'), '<main>App</main>');
    const app = {
      appId: 'dashboard',
      entry: 'apps/index.html',
      requiredCapabilities: [],
      stateSchemaVersion: 1,
    };
    const writeManifest = (apps: unknown[]) =>
      writeFileSync(
        join(dir, '.duya-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'invalid-app-plugin',
          extensions: { 'com.duya.client': { apps } },
        }),
      );

    writeManifest([app, app]);
    expect(() => readPluginManifest(dir)).toThrow(/duplicate.*appId/i);

    writeManifest([{ ...app, appId: 'Bad ID' }]);
    expect(() => readPluginManifest(dir)).toThrow(/appId/i);

    writeManifest([{ ...app, requiredCapabilities: [''] }]);
    expect(() => readPluginManifest(dir)).toThrow(/requiredCapabilities/i);

    writeManifest([{ ...app, stateSchemaVersion: 0 }]);
    expect(() => readPluginManifest(dir)).toThrow(/stateSchemaVersion/i);
  });

  it('accepts resource-only surfaces and rejects references to undeclared MCP servers', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    mkdirSync(join(dir, 'mcp'), { recursive: true });
    writeFileSync(
      join(dir, 'mcp', 'servers.json'),
      JSON.stringify({ servers: [{ name: 'dashboard', transport: 'stdio', command: 'node' }] }),
    );
    const manifestPath = join(dir, '.duya-plugin', 'plugin.json');
    const app = {
      appId: 'dashboard',
      ui: {
        surfaces: [
          {
            id: 'overview',
            title: { en: 'Overview', zh: '概览' },
            icon: 'chart-bar',
            server: 'dashboard',
            resourceUri: 'ui://dashboard/overview',
            availability: 'session',
          },
        ],
      },
      requiredCapabilities: [],
      stateSchemaVersion: 1,
    };
    const writeManifest = (apps: unknown[]) =>
      writeFileSync(
        manifestPath,
        JSON.stringify({
          name: 'resource-ui-plugin',
          extensions: { 'com.duya.client': { apps } },
        }),
      );

    writeManifest([app]);
    const manifest = readPluginManifest(dir);
    expect(manifest.apps?.[0]?.entry).toBeUndefined();
    expect(manifest.apps?.[0]?.ui?.surfaces[0]?.server).toBe('dashboard');

    writeManifest([
      {
        ...app,
        ui: { surfaces: [{ ...app.ui.surfaces[0], server: 'other-plugin-server' }] },
      },
    ]);
    expect(() => readPluginManifest(dir)).toThrow(/server other-plugin-server is not declared.*mcpServers/i);
  });

  it('rejects App entry traversal and symlinks escaping the plugin package', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    mkdirSync(join(dir, 'apps', 'external'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'external', 'index.html'), '<main>External</main>');
    const writeManifest = (entry: string) =>
      writeFileSync(
        join(dir, '.duya-plugin', 'plugin.json'),
        JSON.stringify({
          name: 'unsafe-app-plugin',
          extensions: {
            'com.duya.client': {
              apps: [
                {
                  appId: 'external',
                  entry,
                  requiredCapabilities: [],
                  stateSchemaVersion: 1,
                },
              ],
            },
          },
        }),
      );

    writeManifest('../outside/index.html');
    expect(() => readPluginManifest(dir)).toThrow(/entry/i);

    const realpath = vi.spyOn(fs, 'realpathSync').mockImplementation((candidate) => {
      const candidatePath = String(candidate);
      if (candidatePath.endsWith(join('apps', 'external', 'index.html'))) {
        return join(dir, '..', 'outside', 'index.html');
      }
      return candidatePath;
    });
    writeManifest('apps/external/index.html');
    try {
      expect(() => readPluginManifest(dir)).toThrow(/entry/i);
    } finally {
      realpath.mockRestore();
    }
  });

  it('leaves legacy manifests without app declarations unchanged', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({ name: 'legacy-plugin', version: '1.0.0', description: 'No Apps.' }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.apps).toBeUndefined();
    expect(manifest.components?.appConnections).toEqual([]);
  });

  it('parses identity fields and derives id from name', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'my-plugin',
        version: '1.0.0',
        description: 'A minimal plugin.',
        author: { name: 'DUYA Team' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(manifest.id).toBe('com.duya.my-plugin');
    expect(manifest.name).toBe('my-plugin');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.author.name).toBe('DUYA Team');
    // No capability files on disk → empty capabilities + empty components.
    expect(manifest.capabilities.skills).toBeUndefined();
    expect(manifest.components?.skills).toEqual([]);
  });

  it('resolves skills + mcpServers + workflows from disk', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'full-plugin',
        version: '0.2.0',
        description: 'A plugin with disk capabilities.',
      }),
    );
    // skills/<name>/SKILL.md
    mkdirSync(join(dir, 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'alpha', 'SKILL.md'), '# Alpha\n');
    mkdirSync(join(dir, 'skills', 'beta'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'beta', 'SKILL.md'), '# Beta\n');
    // mcp/servers.json
    mkdirSync(join(dir, 'mcp'), { recursive: true });
    writeFileSync(
      join(dir, 'mcp', 'servers.json'),
      JSON.stringify({
        servers: [{ name: 'my-mcp', command: 'node', args: ['server.js'] }],
      }),
    );
    // permissions/policy.json
    mkdirSync(join(dir, 'permissions'), { recursive: true });
    writeFileSync(
      join(dir, 'permissions', 'policy.json'),
      JSON.stringify({
        defaultMode: 'read',
        permissions: [{ name: 'workspace.read' }],
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.capabilities.skills).toEqual(['alpha', 'beta']);
    expect(manifest.capabilities.mcpServers).toEqual([
      { name: 'my-mcp', command: 'node', args: ['server.js'] },
    ]);
    expect(manifest.components?.skills).toEqual(['alpha', 'beta']);
    expect(manifest.components?.mcpServers).toEqual(['my-mcp']);
    expect(manifest.permissionPolicy?.defaultMode).toBe('read');
    expect(manifest.permissions).toEqual([{ name: 'workspace.read', scope: undefined, domains: undefined }]);
  });

  it('parses optional interface + setup fields', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'market-plugin',
        version: '1.0.0',
        description: 'Has market UI metadata.',
        author: { name: 'DUYA Team' },
        homepage: 'https://example.com',
        license: 'MIT',
        keywords: ['example', 'test'],
        interface: {
          displayName: 'Market Plugin',
          longDescription: 'A longer description for the market.',
          category: 'development',
          brandColor: '#ff0000',
        },
        setup: [
          { id: 'token', label: 'API Token', type: 'secret', required: true },
        ],
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.homepage).toBe('https://example.com');
    expect(manifest.license).toBe('MIT');
    expect(manifest.keywords).toEqual(['example', 'test']);
    expect(manifest.interface?.displayName).toBe('Market Plugin');
    expect(manifest.interface?.category).toBe('development');
    expect(manifest.interface?.brandColor).toBe('#ff0000');
    expect(manifest.setup).toEqual([
      { id: 'token', label: 'API Token', type: 'secret', required: true, connectionId: undefined },
    ]);
  });

  it('derives components.appConnections from .app.json (plan 455 D3)', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({ name: 'app-plugin', version: '1.0.0', description: 'Declares apps.' }),
    );
    // Upstream app-schema array shape (plan 455-open-connector-registry).
    writeFileSync(
      join(dir, '.app.json'),
      JSON.stringify({
        apps: [{ id: 'github' }, { id: 'slack', category: 'communication' }],
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.components?.appConnections).toEqual(['github', 'slack']);
  });

  it('prefers .app.json over the legacy apps/connections.json layout', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({ name: 'dual-plugin', version: '1.0.0', description: 'Both layouts.' }),
    );
    writeFileSync(join(dir, '.app.json'), JSON.stringify({ apps: [{ id: 'figma' }] }));
    mkdirSync(join(dir, 'apps'), { recursive: true });
    writeFileSync(
      join(dir, 'apps', 'connections.json'),
      JSON.stringify([{ id: 'notion', provider: 'notion' }]),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.components?.appConnections).toEqual(['figma']);
  });

  it('falls back to legacy apps/connections.json when .app.json is absent', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({ name: 'legacy-plugin', version: '1.0.0', description: 'Legacy apps.' }),
    );
    mkdirSync(join(dir, 'apps'), { recursive: true });
    writeFileSync(
      join(dir, 'apps', 'connections.json'),
      JSON.stringify([{ id: 'google', provider: 'google', required: true }]),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.components?.appConnections).toEqual(['google']);
  });

  it('tolerates a malformed .app.json (empty appConnections, no throw)', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({ name: 'broken-apps', version: '1.0.0', description: 'Bad .app.json.' }),
    );
    writeFileSync(join(dir, '.app.json'), '{ not json');

    const manifest = readPluginManifest(dir);
    expect(manifest.components?.appConnections).toEqual([]);
  });

  it('parses interface.shortDescription and defaultPrompt (codex parity)', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'prompted',
        version: '1.0.0',
        description: 'Has prompts.',
        interface: {
          displayName: 'Prompted',
          shortDescription: 'Short and sweet',
          defaultPrompt: ['Do the thing', '  ', 'x'.repeat(200), 'Second prompt'],
        },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.interface?.shortDescription).toBe('Short and sweet');
    // Empty and >128-char prompts dropped; capped at 3.
    expect(manifest.interface?.defaultPrompt).toEqual(['Do the thing', 'Second prompt']);
  });
});

describe('example Plugin UI packages', () => {
  it('loads the resource-only report viewer and binds its surface to its MCP server', () => {
    const manifest = readPluginManifest(join(__dirname, '../../../../..', 'plugins', 'examples', 'report-viewer'));
    const app = manifest.apps?.find((candidate) => candidate.appId === 'reports');

    expect(app?.entry).toBeUndefined();
    expect(app?.ui?.surfaces).toEqual([expect.objectContaining({
      id: 'report-overview',
      server: 'reports',
      resourceUri: 'ui://reports/overview',
      availability: 'session',
    })]);
    expect(manifest.capabilities.mcpServers?.map((server) => server.name)).toContain('reports');
  });

  it('keeps the hello example on its legacy static entry', () => {
    const manifest = readPluginManifest(join(__dirname, '../../../../..', 'plugins', 'examples', 'hello-app'));
    expect(manifest.apps?.find((candidate) => candidate.appId === 'hello')?.entry)
      .toBe('apps/hello/index.html');
  });
});

// ----------------------------------------------------------------------------
// v1 compatibility — existing v1 manifests must parse with zero changes
// ----------------------------------------------------------------------------

describe('readPluginManifest — v1 compatibility', () => {
  it('parses a well-formed v1 manifest', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v1',
        id: 'com.duya.example',
        name: 'Example',
        version: '1.0.0',
        description: 'An example v1 plugin.',
        author: { name: 'DUYA Team' },
        capabilities: {
          skills: ['alpha', 'beta'],
          mcpServers: [{ name: 'example-mcp', command: 'node' }],
        },
        permissions: [{ name: 'workspace.read' }],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v1');
    expect(manifest.id).toBe('com.duya.example');
    expect(manifest.capabilities.skills).toEqual(['alpha', 'beta']);
    expect(manifest.capabilities.mcpServers).toEqual([
      { name: 'example-mcp', command: 'node', args: undefined },
    ]);
    // v1 manifests do not carry components / permissionPolicy / publisher.
    expect(manifest.components).toBeUndefined();
    expect(manifest.permissionPolicy).toBeUndefined();
    expect(manifest.publisher).toBeUndefined();
  });

  it('rejects v1 manifest missing capabilities', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v1',
        id: 'com.duya.no-caps',
        name: 'NoCaps',
        version: '1.0.0',
        description: 'Missing capabilities.',
        author: { name: 'DUYA Team' },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );
    expect(() => readPluginManifest(dir)).toThrow('capabilities');
  });
});

// ----------------------------------------------------------------------------
// v2 parsing — components / permissionPolicy / publisher
// ----------------------------------------------------------------------------

describe('readPluginManifest — v2 parsing', () => {
  it('parses a v2 manifest with components, permissionPolicy, and publisher', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.v2-plugin',
        name: 'V2 Plugin',
        version: '2.0.0',
        description: 'A v2 plugin with workflows.',
        author: { name: 'DUYA Team' },
        capabilities: {
          mcpServers: [{ name: 'lit', command: 'node' }],
        },
        components: {
          mcpServers: ['lit'],
          skills: ['paper-analysis'],
          workflows: ['literature-review'],
          appConnections: [],
        },
        permissionPolicy: {
          defaultMode: 'write',
          writeActionsRequireApproval: true,
          destructiveActionsRequireApproval: true,
        },
        publisher: {
          name: 'DUYA',
          url: 'https://duya.dev',
          verified: true,
        },
        permissions: [{ name: 'workspace.read' }],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(manifest.components).toEqual({
      mcpServers: ['lit'],
      skills: ['paper-analysis'],
      workflows: ['literature-review'],
      appConnections: [],
    });
    expect(manifest.permissionPolicy).toEqual({
      defaultMode: 'write',
      writeActionsRequireApproval: true,
      destructiveActionsRequireApproval: true,
    });
    expect(manifest.publisher).toEqual({
      name: 'DUYA',
      url: 'https://duya.dev',
      verified: true,
    });
  });

  it('binds App surfaces to legacy capabilities.mcpServers', () => {
    const app = {
      appId: 'viewer',
      ui: {
        surfaces: [
          {
            id: 'overview',
            title: { en: 'Overview', zh: '概览' },
            icon: 'chart-bar',
            server: 'dashboard',
            resourceUri: 'ui://dashboard/overview',
            availability: 'always',
          },
        ],
      },
      requiredCapabilities: [],
      stateSchemaVersion: 1,
    };
    const writeManifest = (surfaceServer: string) =>
      writeFileSync(
        join(dir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 'duya.plugin.v2',
          id: 'com.duya.v2-resource-ui',
          name: 'V2 Resource UI',
          version: '2.0.0',
          description: 'A v2 resource-backed UI.',
          author: { name: 'DUYA Team' },
          capabilities: { mcpServers: [{ name: 'dashboard', command: 'node' }] },
          extensions: {
            'com.duya.client': {
              apps: [{
                ...app,
                ui: { surfaces: [{ ...app.ui.surfaces[0], server: surfaceServer }] },
              }],
            },
          },
          permissions: [],
          engines: { duya: '>=0.1.0' },
        }),
      );

    writeManifest('dashboard');
    expect(readPluginManifest(dir).apps?.[0]?.ui?.surfaces[0]?.server).toBe('dashboard');

    writeManifest('missing');
    expect(() => readPluginManifest(dir)).toThrow(/server missing is not declared.*mcpServers/i);
  });

  it('parses a v2 manifest that omits capabilities in favour of components', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.v2-components-only',
        name: 'ComponentsOnly',
        version: '2.0.0',
        description: 'A v2 plugin using only components.',
        author: { name: 'DUYA Team' },
        components: {
          mcpServers: [],
          skills: [],
          workflows: ['review'],
          appConnections: [],
        },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    // capabilities is synthesised as an empty object — downstream code
    // can read manifest.capabilities.* without a separate undefined check.
    expect(manifest.capabilities).toBeDefined();
    expect(manifest.capabilities.skills).toBeUndefined();
    expect(manifest.components?.workflows).toEqual(['review']);
  });

  it('parses a v2 manifest without components (components is optional in the type)', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.v2-minimal',
        name: 'MinimalV2',
        version: '2.0.0',
        description: 'Minimal v2.',
        author: { name: 'DUYA Team' },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(manifest.components).toBeUndefined();
    expect(manifest.permissionPolicy).toBeUndefined();
  });
});

// ----------------------------------------------------------------------------
// Schema version rejection
// ----------------------------------------------------------------------------

describe('readPluginManifest — unsupported schemaVersion', () => {
  it('rejects an unknown schemaVersion', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v3',
        id: 'com.duya.future',
        name: 'Future',
        version: '3.0.0',
        description: 'From the future.',
        author: { name: 'DUYA Team' },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );
    expect(() => readPluginManifest(dir)).toThrow('Unsupported schemaVersion');
  });
});

// ----------------------------------------------------------------------------
// readPluginManifestLenient — graceful degradation (never throws)
// ----------------------------------------------------------------------------

describe('readPluginManifestLenient — graceful fallback', () => {
  it('reads a minimal .duya-plugin/plugin.json and returns a full manifest', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'lenient-plugin',
        version: '0.1.0',
        description: 'Lenient test.',
      }),
    );

    const result = readPluginManifestLenient(dir);
    expect(result.source).toBe('plugin.json');
    expect(result.warnings).toEqual([]);
    expect(result.manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(result.manifest.name).toBe('lenient-plugin');
    // agentContext falls back to description when interface.longDescription is absent.
    expect(result.agentContext).toBe('Lenient test.');
  });

  it('falls back to legacy plugin.json when .duya-plugin/ is absent', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.json-only',
        name: 'JsonOnly',
        version: '2.0.0',
        description: 'JSON only plugin.',
        author: { name: 'DUYA Team' },
        components: { mcpServers: [], skills: [], workflows: [], appConnections: [] },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const result = readPluginManifestLenient(dir);
    expect(result.source).toBe('plugin.json');
    expect(result.manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(result.manifest.components?.workflows).toEqual([]);
  });

  it('returns warnings when plugin.json is malformed', () => {
    writeFileSync(join(dir, 'plugin.json'), '{ not valid json }');

    const result = readPluginManifestLenient(dir);
    expect(result.source).toBe('plugin.json');
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.manifest).toEqual({});
  });

  it('returns warnings (does not throw) when neither manifest exists', () => {
    const result = readPluginManifestLenient(dir);
    expect(result.source).toBe('plugin.json');
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.manifest).toEqual({});
    expect(result.agentContext).toBe('');
  });
});

// ----------------------------------------------------------------------------
// Plan 335 — Agent Plugins 1.0.0 compatibility
// ----------------------------------------------------------------------------

describe('readPluginManifest — extensions passthrough (Plan 335)', () => {
  it('passes through object-valued namespaces from a minimal manifest', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'ext-plugin',
        version: '1.0.0',
        description: 'Has extensions.',
        extensions: {
          'com.example.client': { hooks: { enabled: true } },
          'com.another': { nested: { flag: 'x' } },
        },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.extensions).toEqual({
      'com.example.client': { hooks: { enabled: true } },
      'com.another': { nested: { flag: 'x' } },
    });
  });

  it('treats a non-object top-level extensions block as empty', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'ext-bad',
        version: '1.0.0',
        description: 'Bad extensions.',
        extensions: 'not-an-object',
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.extensions).toEqual({});
  });

  it('passes through extensions from a legacy v2 manifest', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.ext-legacy',
        name: 'ExtLegacy',
        version: '2.0.0',
        description: 'Legacy with extensions.',
        author: { name: 'DUYA Team' },
        extensions: { 'com.example.client': { enabled: true } },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.extensions).toEqual({ 'com.example.client': { enabled: true } });
  });
});

describe('readPluginManifest — standard Agent Plugins package detection (Plan 335)', () => {
  const AGENT_PLUGINS_PLUGIN_SCHEMA =
    'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

  it('enters the standard package path when $schema matches exactly', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGINS_PLUGIN_SCHEMA,
        name: 'standard-plugin',
        version: '1.0.0',
        description: 'A standard Agent Plugins package.',
      }),
    );
    // A standard package follows the spec layout: standard mcp.json not
    // duya's mcp/servers.json.
    writeFileSync(
      join(dir, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {
          remote: { type: 'streamable-http', url: 'https://mcp.example.com' },
        },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(manifest.id).toBe('agent.standard-plugin');
    expect(manifest.name).toBe('standard-plugin');
    expect(manifest.capabilities.mcpServers).toEqual([
      { name: 'remote', transport: 'streamable-http', url: 'https://mcp.example.com' },
    ]);
    expect(manifest.components?.mcpServers).toEqual(['remote']);
  });

  it('reads duya-specific fields from the com.duya.client extension', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGINS_PLUGIN_SCHEMA,
        name: 'duya-plugin',
        version: '0.1.0',
        description: 'A standard package carrying duya-specific fields.',
        extensions: {
          'com.duya.client': {
            engines: { duya: '>=0.9.0', node: '>=18' },
            permissions: [{ name: 'file-read', scope: 'project' }],
            setup: [{ id: 'api-key', label: 'API Key', type: 'secret', required: true }],
            permissionPolicy: { defaultMode: 'write' },
          },
        },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.engines).toEqual({ duya: '>=0.9.0', node: '>=18' });
    expect(manifest.permissions).toEqual([{ name: 'file-read', scope: 'project' }]);
    expect(manifest.setup).toEqual([
      { id: 'api-key', label: 'API Key', type: 'secret', required: true },
    ]);
    expect(manifest.permissionPolicy).toEqual({ defaultMode: 'write' });
  });

  it('binds App surfaces to servers discovered from standard mcp.json', () => {
    const app = {
      appId: 'viewer',
      ui: {
        surfaces: [
          {
            id: 'overview',
            title: { en: 'Overview', zh: '概览' },
            icon: 'chart-bar',
            server: 'remote',
            resourceUri: 'ui://remote/overview',
            availability: 'session',
          },
        ],
      },
      requiredCapabilities: [],
      stateSchemaVersion: 1,
    };
    const writeManifest = (surfaceServer: string) => {
      writeFileSync(
        join(dir, 'plugin.json'),
        JSON.stringify({
          $schema: AGENT_PLUGINS_PLUGIN_SCHEMA,
          name: 'standard-resource-ui',
          version: '1.0.0',
          description: 'A standard resource-backed UI.',
          extensions: {
            'com.duya.client': {
              apps: [{
                ...app,
                ui: { surfaces: [{ ...app.ui.surfaces[0], server: surfaceServer }] },
              }],
            },
          },
        }),
      );
      writeFileSync(
        join(dir, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            remote: { type: 'streamable-http', url: 'https://mcp.example.com' },
          },
        }),
      );
    };

    writeManifest('remote');
    expect(readPluginManifest(dir).apps?.[0]?.ui?.surfaces[0]?.server).toBe('remote');

    writeManifest('missing');
    expect(() => readPluginManifest(dir)).toThrow(/server missing is not declared.*mcpServers/i);
  });

  it('defaults duya-specific fields when the com.duya.client extension is absent', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGINS_PLUGIN_SCHEMA,
        name: 'plain-standard',
        version: '1.0.0',
        description: 'A bare standard package.',
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.permissions).toEqual([]);
    expect(manifest.engines).toEqual({ duya: '>=0.1.0' });
    expect(manifest.setup).toBeUndefined();
  });

  it('does not enter the standard path when $schema is absent (legacy path)', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.plain',
        name: 'PlainV2',
        version: '2.0.0',
        description: 'A legacy v2 manifest without $schema.',
        author: { name: 'DUYA Team' },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(manifest.id).toBe('com.duya.plain');
  });

  it('does not enter the standard path when $schema is a different URL', () => {
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/2.0.0/plugin.schema.json',
        schemaVersion: 'duya.plugin.v2',
        id: 'com.duya.other',
        name: 'OtherSchema',
        version: '2.0.0',
        description: 'A non-standard $schema.',
        author: { name: 'DUYA Team' },
        permissions: [],
        engines: { duya: '>=0.1.0' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.schemaVersion).toBe('duya.plugin.v2');
    expect(manifest.id).toBe('com.duya.other');
  });
});

// ----------------------------------------------------------------------------
// Foreign dot-folder layouts (plan 529 follow-up)
//
// duya consumes the Claude Code / Codex / Cursor plugin directories
// directly, so readPluginManifest must accept their folder names. All
// three use the same minimal shape as `.duya-plugin/plugin.json`; the
// only real differences are the folder and that foreign manifests may
// omit `version` / `description`.
// ----------------------------------------------------------------------------

describe('readPluginManifest — foreign dot-folder layouts', () => {
  it('reads a Claude Code .claude-plugin/plugin.json (no version)', () => {
    // Exact shape from anthropics/claude-plugins-official:
    // plugins/agent-sdk-dev/.claude-plugin/plugin.json
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'agent-sdk-dev',
        description: 'Claude Agent SDK Development Plugin',
        author: { name: 'Anthropic', email: 'support@anthropic.com' },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.name).toBe('agent-sdk-dev');
    expect(manifest.version).toBe('0.0.0'); // missing → neutral default
    expect(manifest.description).toBe('Claude Agent SDK Development Plugin');
    expect(manifest.author.name).toBe('Anthropic');
  });

  it('reads a Codex .codex-plugin/plugin.json', () => {
    mkdirSync(join(dir, '.codex-plugin'));
    writeFileSync(
      join(dir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'codex-thing',
        version: '1.2.0',
        description: 'A Codex plugin',
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.name).toBe('codex-thing');
    expect(manifest.version).toBe('1.2.0');
  });

  it('reads a Cursor .cursor-plugin/plugin.json', () => {
    mkdirSync(join(dir, '.cursor-plugin'));
    writeFileSync(
      join(dir, '.cursor-plugin', 'plugin.json'),
      JSON.stringify({ name: 'cursor-thing', description: 'A Cursor plugin' }),
    );

    expect(readPluginManifest(dir).name).toBe('cursor-thing');
  });

  it('prefers duya-native .duya-plugin over compat folders', () => {
    mkdirSync(join(dir, '.duya-plugin'));
    writeFileSync(
      join(dir, '.duya-plugin', 'plugin.json'),
      JSON.stringify({ name: 'duya-native', version: '2.0.0', description: 'native' }),
    );
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'claude-copy', description: 'foreign' }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.name).toBe('duya-native');
    expect(manifest.version).toBe('2.0.0');
  });

  it('still requires name in a foreign manifest', () => {
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ description: 'no name here' }),
    );

    expect(() => readPluginManifest(dir)).toThrow(/name/);
  });

  it('defaults a missing description instead of throwing', () => {
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'minimal' }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.name).toBe('minimal');
    expect(manifest.description).toBeUndefined();
  });
});

// ----------------------------------------------------------------------------
// Plan 531 — foreign layouts are normalized through the format registry
// before the generic reader runs. Fixture trimmed from the real
// openai/plugins/plugins/figma/.codex-plugin/plugin.json.
// ----------------------------------------------------------------------------

describe('readPluginManifest — Codex layout via the format registry', () => {
  it('maps Codex composerIcon/logo onto the canonical interface icon', () => {
    mkdirSync(join(dir, '.codex-plugin'));
    writeFileSync(
      join(dir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'figma',
        version: '2.0.20',
        description: 'Figma workflows for design implementation.',
        author: { name: 'Figma', url: 'https://www.figma.com' },
        homepage: 'https://www.figma.com',
        license: 'LicenseRef-Figma-Developer-Terms',
        keywords: ['figma', 'design'],
        skills: './skills/',
        apps: './.app.json',
        interface: {
          displayName: 'Figma',
          shortDescription: 'Figma design-to-code workflows',
          category: 'Creativity',
          brandColor: '#1ABCFE',
          composerIcon: './assets/logo-padded.png',
          logo: './assets/logo-padded.png',
        },
      }),
    );

    const manifest = readPluginManifest(dir);
    expect(manifest.name).toBe('figma');
    expect(manifest.version).toBe('2.0.20');
    expect(manifest.author.name).toBe('Figma');
    expect(manifest.author.url).toBe('https://www.figma.com');
    expect(manifest.license).toBe('LicenseRef-Figma-Developer-Terms');
    // The registry maps Codex's composerIcon → duya's canonical icon.
    expect(manifest.interface?.icon).toBe('./assets/logo-padded.png');
    expect(manifest.interface?.displayName).toBe('Figma');
    expect(manifest.interface?.brandColor).toBe('#1ABCFE');
    expect(manifest.apps).toBeUndefined();
  });

  it('defaults the author when a foreign manifest omits it', () => {
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'anonymous-plugin' }),
    );
    const manifest = readPluginManifest(dir);
    expect(manifest.name).toBe('anonymous-plugin');
    expect(manifest.version).toBe('0.0.0');
    expect(manifest.author.name).toBe('Unknown');
  });
});

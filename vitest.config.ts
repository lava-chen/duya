import { defineConfig } from 'vitest/config'
import path from 'path'
import { fileURLToPath } from 'url'
import { existsSync, readFileSync, realpathSync } from 'node:fs'

// Resolve workspace exports to source so tests use this checkout's files.
const WORKSPACE_SOURCE_ALIASES = [
  'packages/ai',
  'packages/harness',
  'packages/client',
  'packages/plugin',
  'packages/tui-sdk',
  'agents/coding',
].flatMap((relDir) => {
  const directory = new URL(`./${relDir}/`, import.meta.url)
  const manifestUrl = new URL('package.json', directory)
  if (!existsSync(manifestUrl)) return []
  const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8')) as {
    name: string;
    exports?: Record<string, string | { types?: string; import?: string; default?: string }>;
  }
  if (!manifest.exports) return []
  return Object.entries(manifest.exports).sort(([a], [b]) => Number(a.includes('*')) - Number(b.includes('*')) || b.length - a.length).map(([key, value]) => {
    const target = typeof value === 'string' ? value : value.types ?? value.import ?? value.default
    if (!target) throw new Error(`Missing source export target: ${manifest.name}${key}`)
    const specifier = manifest.name + (key === '.' ? '' : key.slice(1))
    const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const [head, ...rest] = specifier.split('*')
    const tail = rest.join('*')
    // Accept wildcard imports with or without an explicit source extension.
    const pattern = specifier.includes('*')
      ? `^${escape(head)}(.*?)(\\.[jt]s)?${escape(tail)}$`
      : `^${escape(specifier)}$`
    const source = target.replace(/^\.\/dist\//, './src/').replace(/\.d\.ts$/, '.ts').replace(/\.js$/, '.ts')
    return { find: new RegExp(pattern), replacement: fileURLToPath(new URL(source.replace('*', '$1'), directory)) }
  })
})

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)))

/** Allow Vite to read linked dependencies when node_modules resolves outside this checkout. */
function resolveFsAllow(): string[] | undefined {
  let target: string
  try {
    target = realpathSync(path.join(REPO_ROOT, 'node_modules'))
  } catch {
    return undefined
  }
  const root = REPO_ROOT + path.sep
  if (target.toLowerCase().startsWith(root.toLowerCase())) return undefined
  return [REPO_ROOT, target]
}

const FS_ALLOW = resolveFsAllow()

export default defineConfig({
  root: __dirname,
  server: FS_ALLOW ? { fs: { allow: FS_ALLOW } } : undefined,
  test: {
    globals: true,
    environment: 'node',
    include: [
      'packages/ui/src/**/*.test.ts',
      'packages/client/src/browser-host/**/*.test.tsx',
      'packages/ui/src/**/*.test.tsx',
      'packages/ui/src/**/*.spec.ts',
      'apps/desktop/src/main/**/*.test.ts',
      'apps/desktop/scripts/**/*.test.ts',
      'apps/web/tests/**/*.test.ts',
      'packages/*/tests/**/*.test.ts',
      'packages/*/tests/**/*.spec.ts',
      'packages/ai/src/**/*.test.ts',
      'packages/harness/src/**/*.test.ts',
      'packages/client/src/**/*.test.ts',
      'packages/plugin/src/**/*.test.ts',
      'agents/*/src/**/*.test.ts',
      'agents/*/src/**/*.test.tsx',
      'apps/cli/src/**/*.test.ts',
      'apps/cli/test/**/*.test.ts',
      'apps/cli/tests/**/*.test.ts',
      'apps/cli/tests/**/*.spec.ts',
      'scripts/**/*.test.ts',
    ],
    exclude: ['node_modules', 'dist', '.next'],
    setupFiles: ['./tests/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '.next/**',
        '**/*.d.ts',
        '**/*.config.ts',
        '**/*.test.ts',
        '**/*.test.tsx',
      ],
    },
    testTimeout: 30000,
    hookTimeout: 30000,
  },
  resolve: {
    // Mirror vite.config.ts: prefer `.ts` over `.js` so test runs pick
    // up the latest source instead of stale committed `.js` artifacts.
    extensions: ['.mjs', '.mts', '.ts', '.tsx', '.js', '.jsx', '.json'],
    alias: [
      { find: '@duya/client/host/workbench.css', replacement: path.resolve(__dirname, 'packages/client/src/browser-host/styles/workbench.css') },
      ...WORKSPACE_SOURCE_ALIASES,
      { find: '@', replacement: path.resolve(__dirname, './packages/ui/src') },
      { find: '@duya/ui/styles.css', replacement: path.resolve(__dirname, './packages/ui/src/styles/index.css') },
      { find: /^@duya\/ui\/(.*)$/, replacement: path.resolve(__dirname, './packages/ui/src') + '/$1' },
      { find: '@duya/ui', replacement: path.resolve(__dirname, './packages/ui/src/index.ts') },
      // Test the same native module copy used by the Host and CLI.
      { find: /^better-sqlite3$/, replacement: path.resolve(__dirname, './node_modules/better-sqlite3') },
    ],
  },
})

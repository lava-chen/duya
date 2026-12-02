import { defineConfig } from 'vitest/config'
import path from 'path'
import { fileURLToPath } from 'url'
import { existsSync, readFileSync, realpathSync } from 'node:fs'

// Follow this checkout's declared exports, including relocated source subpaths.
// Shared dependency junctions otherwise let Vite read the primary manifest.
const WORKSPACE_SOURCE_ALIASES = ['ai', 'harness', 'client'].flatMap((name) => {
  const directory = new URL(`./packages/${name}/`, import.meta.url)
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
    // A wildcard subpath may be spelled with the extension the source file
    // uses (`.../foo.js`). Capturing the extension separately keeps the
    // template's own suffix from doubling it into `foo.js.ts`, which does
    // not exist — so both spellings resolve to the same file.
    const pattern = specifier.includes('*')
      ? `^${escape(head)}(.*?)(\\.[jt]s)?${escape(tail)}$`
      : `^${escape(specifier)}$`
    const source = target.replace(/^\.\/dist\//, './src/').replace(/\.d\.ts$/, '.ts').replace(/\.js$/, '.ts')
    return { find: new RegExp(pattern), replacement: fileURLToPath(new URL(source.replace('*', '$1'), directory)) }
  })
})

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)))

/**
 * Vite's `server.fs.allow` defaults to the workspace root, and Vite resolves
 * every import to its REAL path before reading it. A worktree's `node_modules`
 * is a JUNCTION to the primary checkout (see `docs/development/worktree.md`),
 * so a third-party DEEP import — `react-syntax-highlighter/dist/esm/languages/
 * prism/bash.js` — resolves to a real path under the primary checkout, which
 * is OUTSIDE this root. The read is refused and the import dies with "Failed
 * to load url … Does the file exist?", taking the whole test file with it:
 * two `@duya/ui` markdown suites fail in every worktree and pass in the
 * primary checkout, which is the signature of a path-scope problem and not
 * of a product defect.
 *
 * The junction target is DERIVED from the resolved path rather than written
 * down, so the primary checkout widens nothing: there the target is already
 * inside the root, Vite's default allow list already covers it, and this
 * returns `undefined` and leaves the default in place.
 */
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
      'packages/ui/src/**/*.test.tsx',
      'packages/ui/src/**/*.spec.ts',
      'apps/desktop/src/main/**/*.test.ts',
      'apps/desktop/scripts/**/*.test.ts',
      'apps/desktop/voice/**/*.test.ts',
      'apps/web/tests/**/*.test.ts',
      // Plan 587 M5.2: the contracts boundary. Collected deliberately, because
      // a test file outside `include` is a test nobody ever runs, and
      // `check-test-coverage` treats it as exactly that.
      'apps/desktop/src/contracts/**/*.test.ts',
      'packages/*/tests/**/*.test.ts',
      'packages/*/tests/**/*.spec.ts',
      'packages/ai/src/**/*.test.ts',
      'packages/harness/src/**/*.test.ts',
      'packages/client/src/**/*.test.ts',
      'apps/cli/src/**/*.test.ts',
      // Plan 610 T15: the capability degradation suite sits in `test/`, not
      // `src/`, because it drives the Host HTTP boundary end to end rather
      // than unit-testing a CLI module. A tracked test file outside this array
      // is one no runner collects, which `check-test-coverage` reports as an
      // orphan and correctly calls a test nobody ever runs.
      // No apostrophe characters in this comment: the coverage script reads the
      // include array with a regex over quoted strings and does not strip
      // comments, so one apostrophe here would swallow the glob below.
      'apps/cli/test/**/*.test.ts',
      'apps/cli/tests/**/*.test.ts',
      'apps/cli/tests/**/*.spec.ts',
      'scripts/**/*.test.ts',
      // Plan 587 E4.3: the eval tree. Collected deliberately rather than left to
      // a convention glob, because `check-test-coverage` treats a tracked test
      // file outside `include` as a test nobody ever runs.
      'evals/**/*.test.ts',
    ],
    exclude: ['node_modules', 'dist', '.next'],
    setupFiles: ['./test-setup.ts'],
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
    // 30s, not the 10s this used to be. The number is not about how long a
    // test SHOULD take — it is about how long the runner waits before it
    // gives up on one.
    //
    // The runner does not have idle cores to hand out: at four workers the
    // per-file overhead of this suite grew 1.7-1.8x (collect 255s -> 463s,
    // setup 99s -> 168s, prepare 108s -> 180s) against a worker count that
    // doubled, which is what a contended machine looks like. So a test that
    // needs a fixed amount of work gets noticeably less of it, and a 10s
    // budget turns that into a timeout.
    //
    // A timeout raised by load is indistinguishable from a timeout raised by
    // a real defect: the same red job, the same message, two different
    // meanings. The files that are genuinely heavy carry their own explicit
    // budgets (the 30,000-delta simulation, the 80-column PTY suite, the
    // child-session integration test), and those budgets are what a defect
    // has to beat.
    //
    // A synchronous test cannot be interrupted anyway — the budget is
    // checked after it returns — so the files that blow past it (the UI
    // popover suite, whose cases take 4-14s) were never at risk from this
    // number in the first place.
    testTimeout: 30000,
    hookTimeout: 30000,
  },
  resolve: {
    // Mirror vite.config.ts: prefer `.ts` over `.js` so test runs pick
    // up the latest source instead of stale committed `.js` artifacts.
    extensions: ['.mjs', '.mts', '.ts', '.tsx', '.js', '.jsx', '.json'],
    alias: [
      ...WORKSPACE_SOURCE_ALIASES,
      { find: '@', replacement: path.resolve(__dirname, './packages/ui/src') },
      { find: '@duya/ui/styles.css', replacement: path.resolve(__dirname, './packages/ui/src/styles/globals.css') },
      { find: /^@duya\/ui\/(.*)$/, replacement: path.resolve(__dirname, './packages/ui/src') + '/$1' },
      { find: '@duya/ui', replacement: path.resolve(__dirname, './packages/ui/src/index.ts') },
      // Test the same native module copy used by the Host and CLI.
      { find: /^better-sqlite3$/, replacement: path.resolve(__dirname, './node_modules/better-sqlite3') },
    ],
  },
})

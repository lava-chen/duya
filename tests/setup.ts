import { config } from 'dotenv'
import { join, resolve } from 'path'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'

// Load optional local test configuration.
config({ path: resolve(__dirname, '../.env') })

// Load DOM matchers only for jsdom suites.
if (typeof globalThis.document !== 'undefined' && typeof globalThis.window !== 'undefined') {
  await import('@testing-library/jest-dom/vitest')
}

// Keep tests from appending to the user's memory system log.
if (!process.env.DUYA_MEMORY_LOG_ROOT) {
  process.env.DUYA_MEMORY_LOG_ROOT = mkdtempSync(join(tmpdir(), 'duya-memory-log-test-'))
}

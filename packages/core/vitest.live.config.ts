import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Live probe against a real tastytrade account. Read-only; see tests/live/probe.live.ts.
export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  test: {
    include: ['tests/live/**/*.live.ts'],
    environment: 'node',
    testTimeout: 30_000,
    sequence: { concurrent: false },
    fileParallelism: false
  }
})

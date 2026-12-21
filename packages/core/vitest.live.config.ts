import { defineConfig } from 'vitest/config'

// Live probe against a real tastytrade account. Read-only; see tests/live/probe.live.ts.
export default defineConfig({
  test: {
    include: ['tests/live/**/*.live.ts'],
    environment: 'node',
    testTimeout: 30_000,
    sequence: { concurrent: false },
    fileParallelism: false
  }
})

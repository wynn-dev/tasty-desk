import { createRequire } from 'node:module'
import { defineConfig } from 'vitest/config'

const desktop = createRequire(new URL('../desktop/package.json', import.meta.url))

// Pure modules only (ticket, state machine, options math, layout, format).
// Screens are tested with `one test` (tests/*.one.test.ts) on the simulator.
// These tests must also run where the One CLI never has (a fresh checkout, CI).
export default defineConfig({
  // the app's own tsconfig.json extends a file that `one check` generates
  tsconfig: '../../packages/core/tsconfig.json',
  // One brings its own `react`; a second copy in package.json could reach the app
  resolve: { alias: [{ find: /^react$/, replacement: desktop.resolve('react') }] },
  test: { include: ['unit/**/*.test.ts'] }
})

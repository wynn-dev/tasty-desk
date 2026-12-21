import { defineConfig } from 'vitest/config'

// Pure modules only (ticket, state machine, options math, layout, format).
// Screens are tested with `one test` (tests/*.one.test.ts) on the simulator.
export default defineConfig({
  test: { include: ['unit/**/*.test.ts'] }
})

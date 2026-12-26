import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // also for the iPhone app's code (watchlistOrder.test.ts): its own extends a file that `one check` generates
  tsconfig: './tsconfig.json',
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  test: { name: 'desktop', include: ['tests/**/*.test.ts'], environment: 'node', passWithNoTests: true }
})

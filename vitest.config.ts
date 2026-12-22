import { defineConfig } from 'vitest/config'

// Node-side unit tests. The server's tests use Bun (`bun test`, see apps/server).
export default defineConfig({
  test: {
    projects: ['packages/core', 'packages/protocol', 'packages/charts', 'apps/desktop', 'apps/mobile']
  }
})

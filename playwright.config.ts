import { defineConfig } from '@playwright/test'

// End-to-end tests drive the built Electron app (run `pnpm build` first).
export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'e2e-report' }]] : 'list',
  outputDir: 'e2e-results',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' }
})

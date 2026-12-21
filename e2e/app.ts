import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

export interface Launched {
  app: ElectronApplication
  page: Page
  home: string
  close(opts?: { keepHome?: boolean }): Promise<void>
}

/** Launch the built app against a throwaway profile directory. */
export async function launch(env: Record<string, string> = {}, home?: string): Promise<Launched> {
  const dir = home ?? mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const childEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') childEnv[k] = v
  const app = await electron.launch({
    args: [join(ROOT, 'out/main/index.js')],
    cwd: ROOT,
    env: { ...childEnv, TASTY_DESK_HOME: dir, TASTY_ENV: 'mock', ...env }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return {
    app,
    page,
    home: dir,
    async close(opts) {
      await app.close().catch(() => {})
      if (!opts?.keepHome) rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** A panel by kind: watchlist, positions, orders, account, ticket, chain, chart, timesales. */
export const panel = (page: Page, kind: string) => page.locator(`[data-panel="${kind}"]`).first()

/** Bring a tabbed panel to the front by its tab title. */
export async function showTab(page: Page, title: string) {
  await page.locator('.dv-tab', { hasText: title }).first().click()
}

export async function expectConnected(page: Page) {
  const bar = page.locator('.statusbar')
  for (const label of ['API', 'Quotes', 'Account'])
    await expect(bar.locator('.conn', { hasText: label })).toHaveClass(/conn-connected/, { timeout: 30_000 })
}

export async function pickSymbol(scope: ReturnType<Page['locator']>, symbol: string) {
  const input = scope.locator('.symbol-input input').first()
  await input.click()
  await input.fill(symbol)
  await input.press('Enter')
}

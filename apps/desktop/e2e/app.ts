import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'

const ROOT = resolve(import.meta.dirname, '..')

export interface Launched {
  app: ElectronApplication
  page: Page
  home: string
  server: SimServer
  close(opts?: { keepHome?: boolean; keepServer?: boolean }): Promise<void>
}

export interface LaunchOptions {
  /** extra environment for the app */
  env?: Record<string, string>
  /** reuse a running server (and the profile dir below) instead of starting one */
  server?: SimServer
  home?: string
  /** start the server with --read-only (cannot be switched off from the app) */
  readOnly?: boolean
  /** permissions for this device: "all" (default) or "read,preview,..."; false = do not pair */
  permissions?: string | false
}

/** Start a simulator server, then the built app against a throwaway profile, paired with it. */
export async function launch(opts: LaunchOptions = {}): Promise<Launched> {
  const server = opts.server ?? (await startSimServer({ readOnly: opts.readOnly }))
  const dir = opts.home ?? mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const childEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') childEnv[k] = v
  const pairEnv: Record<string, string> = {}
  if (!opts.server && opts.permissions !== false) pairEnv.TASTY_DESK_PAIR = server.pair(opts.permissions ?? 'all').link
  const app = await electron.launch({
    args: [join(ROOT, 'out/main/index.js')],
    cwd: ROOT,
    env: { ...childEnv, TASTY_DESK_HOME: dir, ...pairEnv, ...(opts.env ?? {}) }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return {
    app,
    page,
    home: dir,
    server,
    async close(o) {
      await app.close().catch(() => {})
      if (!o?.keepHome) rmSync(dir, { recursive: true, force: true })
      if (!o?.keepServer && !opts.server) await server.stop()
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
  for (const label of ['Server', 'API', 'Quotes', 'Account'])
    await expect(bar.locator('.conn', { hasText: label })).toHaveClass(/conn-connected/, { timeout: 30_000 })
}

export async function pickSymbol(scope: ReturnType<Page['locator']>, symbol: string) {
  const input = scope.locator('.symbol-input input').first()
  await input.click()
  await input.fill(symbol)
  await input.press('Enter')
}

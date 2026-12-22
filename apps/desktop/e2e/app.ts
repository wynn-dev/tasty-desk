import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { TastyDeskClient, generateDeviceKey, softwareSigner } from '@tasty-desk/protocol'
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
  /** scripted Touch ID: allow (default), deny, or wait (the test settles each prompt) */
  auth?: 'allow' | 'deny' | 'wait'
}

/** Start a simulator server, then the built app against a throwaway profile, paired with it. */
export async function launch(opts: LaunchOptions = {}): Promise<Launched> {
  const server = opts.server ?? (await startSimServer({ readOnly: opts.readOnly }))
  const dir = opts.home ?? mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
  const childEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') childEnv[k] = v
  const pairEnv: Record<string, string> = {}
  // A fresh profile pairs (also with a server the test started itself); a reused profile is already paired.
  if (!opts.home && opts.permissions !== false) pairEnv.TASTY_DESK_PAIR = server.pair(opts.permissions ?? 'all').link
  const app = await electron.launch({
    args: [join(ROOT, 'out/main/index.js')],
    cwd: ROOT,
    env: { ...childEnv, TASTY_DESK_HOME: dir, TASTY_DESK_TEST_HOOKS: '1', TASTY_DESK_TEST_AUTH: opts.auth ?? 'allow', ...pairEnv, ...(opts.env ?? {}) }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  // App lock: with the scripted Touch ID allowing, it unlocks itself right after launch.
  if ((opts.auth ?? 'allow') === 'allow') await expect(page.locator('.lock-screen')).toHaveCount(0, { timeout: 15_000 })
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

/** Main-process test handles (see installTestHooks in src/main/index.ts). */
export interface TestHooks {
  auth: 'allow' | 'deny' | 'wait'
  prompts: string[]
  settle: null | ((ok: boolean) => void)
  startup(): { launchedAt: number; marks: Record<string, number> }
  lockNow(): void
  resume(): void
}

/** A second device on the same server (think: the phone), speaking the protocol directly. */
export async function pairPhone(server: SimServer, permissions = 'read,preview') {
  const p = server.pair(permissions) as { url: string; code: string }
  const key = await generateDeviceKey()
  const signer = await softwareSigner(key.privateKeyPkcs8, key.publicKey)
  const client = new TastyDeskClient({ url: p.url, signer, client: { name: 'e2e phone', version: '1', platform: 'test' } })
  await client.pair(p.code, 'e2e phone')
  return client
}

/**
 * Place an order the way the app does: review it on the server (a frozen,
 * dry-run intent) and then send exactly that intent. Returns `{ ok, outcome,
 * error, intent }`; refusals (read-only, locked, permissions) come back as
 * `ok: false` with the message.
 */
export async function placeOrder(page: Page, order: Record<string, unknown>) {
  return page.evaluate(async (o) => {
    const t = (window as any).tasty
    try {
      const snap = await t.accountSnapshot()
      const accountNumber = snap.accountNumber ?? snap.selected ?? snap.accounts?.[0]?.accountNumber
      const intent = await t.preview({ accountNumber, order: o, clientRequestId: crypto.randomUUID() })
      if (intent.outcome !== 'reviewed') return { ok: false, outcome: intent.outcome, error: intent.error ?? 'not reviewed', intent }
      const r = await t.submitIntent({ intentId: intent.id, accountNumber })
      return { ok: r.outcome === 'accepted' || r.outcome === 'pending', outcome: r.outcome, error: r.error, intent: r }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }, order)
}

/** Run the built app without driving it, until it exits by itself (benchmark mode). */
export function runApp(home: string, extra: Record<string, string>): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, TASTY_DESK_HOME: home, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  // Outside Electron, the package's export is the path of its binary.
  const child = spawn(createRequire(import.meta.url)('electron') as unknown as string, [join(ROOT, 'out/main/index.js')], { cwd: ROOT, env, timeout: 40_000 })
  let output = ''
  child.stdout.on('data', (d) => (output += d))
  child.stderr.on('data', (d) => (output += d))
  return new Promise((res) => child.on('exit', (code) => res({ code, output })))
}

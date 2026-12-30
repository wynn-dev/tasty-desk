import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
  /** Exercise the packaged menu in a fresh, unpaired profile without prompting macOS. */
  packagedMenu?: boolean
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
  let dir = opts.home
  let quit: (() => Promise<void>) | undefined
  const close: Launched['close'] = async (o) => {
    try {
      await quit?.()
    } finally {
      try {
        if (dir && !o?.keepHome) rmSync(dir, { recursive: true, force: true })
      } finally {
        if (!o?.keepServer && !opts.server) await server.stop()
      }
    }
  }

  try {
    dir ??= mkdtempSync(join(tmpdir(), 'tasty-desk-e2e-'))
    const childEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') childEnv[k] = v
    const pairEnv: Record<string, string> = {}
    // A fresh profile pairs (also with a server the test started itself); a reused profile is already paired.
    if (!opts.home && opts.permissions !== false) pairEnv.TASTY_DESK_PAIR = server.pair(opts.permissions ?? 'all').link
    // Electron looks for a key store on the Linux session bus before the first pairing. On a machine
    // without a desktop that waits 25 s for a portal that cannot start, so tests stay off the bus.
    if (process.platform === 'linux') childEnv.DBUS_SESSION_BUS_ADDRESS = 'disabled:'
    // Chromium saves zoom separately from the desk. Keep it with this test's profile too.
    const app = await electron.launch({
      args: [`--user-data-dir=${join(dir, 'chromium')}`, join(ROOT, opts.packagedMenu ? 'e2e/packaged-menu.cjs' : 'out/main/index.js')],
      cwd: ROOT,
      env: { ...childEnv, TASTY_DESK_HOME: dir, TASTY_DESK_TEST_HOOKS: '1', TASTY_DESK_TEST_AUTH: opts.auth ?? 'allow', ...pairEnv, ...(opts.env ?? {}) }
    })
    const child = app.process()
    const quitLog = join(dir, 'quit.log')
    quit = () => closeApp(app, child, quitLog)
    rmSync(quitLog, { force: true })
    await recordQuit(app, quitLog)
    await ignoreRealPointer(app)
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    // App lock: with the scripted Touch ID allowing, it unlocks itself right after launch.
    if ((opts.auth ?? 'allow') === 'allow') await expect(page.locator('.lock-screen')).toHaveCount(0, { timeout: 15_000 })
    return { app, page, home: dir, server, close }
  } catch (error) {
    // No handle reached the caller. Leave any borrowed profile and server alone.
    await close({ keepHome: !!opts.home }).catch(() => {})
    throw error
  }
}

/**
 * Only the test's mouse counts. The machine's own pointer rests somewhere too, and when another window opens or
 * closes (a test next to this one), the system says it left this one: a crosshair goes, a drag ends.
 */
async function ignoreRealPointer(app: ElectronApplication) {
  await app.evaluate(({ app, BrowserWindow }) => {
    const ignore = (w: Electron.BrowserWindow) => w.setIgnoreMouseEvents(true)
    BrowserWindow.getAllWindows().forEach(ignore)
    app.on('browser-window-created', (_e, w) => ignore(w))
  })
}

/** Have the main process note each step of its quit, and every 5 s that it is still running. */
async function recordQuit(app: ElectronApplication, file: string) {
  await app.evaluate(({ app, BrowserWindow }, file) => {
    // Playwright's quit comes in through the debugger, which can cut into running code, such as a save
    // between its write and its rename. A real quit cannot, so it waits for its turn here too.
    const quit = app.quit.bind(app)
    app.quit = () => void setImmediate(quit)
    const { appendFileSync } = process.getBuiltinModule('node:fs')
    const note = (step: string) => {
      try {
        appendFileSync(file, `${new Date().toISOString()} ${step}\n`)
      } catch {
        /* the profile is gone; never add an error to the quit */
      }
    }
    // Electron answers an uncaught error with a box that blocks the app until someone clicks it.
    process.on('uncaughtExceptionMonitor', (e) => note(`uncaught ${e?.stack ?? e}`))
    const watch = (w: Electron.BrowserWindow) => {
      const id = w.id
      w.on('close', () => note(`window ${id} close`))
      w.on('closed', () => note(`window ${id} closed`))
      w.on('unresponsive', () => note(`window ${id} unresponsive`))
    }
    BrowserWindow.getAllWindows().forEach(watch)
    app.on('browser-window-created', (_e, w) => watch(w))
    app.on('before-quit', () => {
      note('before-quit')
      setInterval(() => note(`main still running, ${BrowserWindow.getAllWindows().length} window(s) open`), 5000).unref()
    })
    app.on('will-quit', () => note('will-quit'))
    app.on('quit', () => note('quit'))
    process.on('exit', () => note('exit'))
  }, file)
}

/** Close the app. If it does not exit, fail with the step its quit is stuck in, and end it. */
async function closeApp(app: ElectronApplication, child: ChildProcess, quitLog: string) {
  const closing = app.close().catch(() => {})
  let timer: NodeJS.Timeout | undefined
  const stuck = await Promise.race([
    closing.then(() => false),
    new Promise<boolean>((r) => (timer = setTimeout(() => r(true), 20_000)))
  ])
  clearTimeout(timer)
  if (!stuck) return
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000 }).stdout ?? ''
  let steps = 'none: the main process never started to quit'
  try {
    steps = readFileSync(quitLog, 'utf8')
  } catch {
    /* nothing recorded */
  }
  // Playwright starts the app as its own process group.
  const group = run('ps', ['-A', '-o', 'pgid=,pid=,stat=,etime=,command='])
    .split('\n')
    .filter((l) => Number(l.trim().split(/\s+/)[0]) === child.pid)
    .map((l) => l.trim().slice(0, 300))
  const stack = process.platform === 'darwin' ? run('sample', [String(child.pid), '1']).slice(0, 20_000) : ''
  const exit = `exit code ${child.exitCode}, signal ${child.signalCode}`
  try {
    process.kill(-child.pid!, 'SIGKILL')
  } catch {
    /* already gone */
  }
  await closing
  throw new Error(`The app did not close within 20 s (${exit}).\nQuit steps:\n${steps}\nProcesses:\n${group.join('\n') || 'none'}\n${stack}`)
}

/** A panel by kind: watchlist, positions, orders, account, ticket, chain, chart, timesales. */
export const panel = (page: Page, kind: string) => page.locator(`[data-panel="${kind}"]`).first()

/** What came of orders and stays until dismissed: the line in the status bar shows the newest, `openResults` all. */
export const results = (page: Page) => page.locator('.order-results .result:not(.result-ok)')
/** What worked, which fades by itself. */
export const doneResult = (page: Page) => page.locator('.order-results .result.result-ok')
/** Opens the list of every result; it closes by itself once the last one is dismissed. */
export async function openResults(page: Page) {
  await page.locator('.results-bar .words, .results-more').last().click()
  await expect(page.locator('.results-list')).toBeVisible()
}

/** Press a checkbox of a setting the server keeps: it turns once the server has confirmed it, so not yet at the click. */
export async function turn(box: ReturnType<Page['locator']>, on: boolean) {
  await box.click()
  await expect(box).toBeChecked({ checked: on })
}

/** Bring a tabbed panel to the front by its tab title. */
export async function showTab(page: Page, title: string) {
  await page.locator('.dv-tab', { hasText: title }).first().click()
}

export async function expectConnected(page: Page) {
  const bar = page.locator('.statusbar')
  for (const label of ['Server', 'API', 'Quotes', 'Account'])
    await expect(bar.locator('.conn', { hasText: label })).toHaveClass(/conn-connected/, { timeout: 30_000 })
  // On a slow start the window opens before the pairing link is used, and asks for one: put that away.
  const pairing = page.locator('.modal', { hasText: 'Pairing link or code' })
  if (await pairing.isVisible()) await pairing.getByRole('button', { name: 'Close' }).click()
}

export async function pickSymbol(scope: ReturnType<Page['locator']>, symbol: string) {
  const input = scope.locator('.symbol-input input').first()
  await input.click()
  await input.fill(symbol)
  await input.press('Enter')
}

/**
 * Click a price in the chain, `rows` below the strike at the money, as a person does: once it is drawn,
 * and still where the pointer went (`unquoted`: a dash will do). Returns the option clicked.
 */
export async function clickOption(page: Page, chain: ReturnType<Page['locator']>, column: 'cBid' | 'cAsk' | 'pBid' | 'pAsk', { rows = 0, unquoted = false } = {}) {
  const cell = () =>
    chain.locator('canvas.grid-canvas').evaluate(
      (el: any, [column, rows, unquoted]) => {
        const g = el.__grid
        const r = g?.levels().atm + rows
        if (!g?.still() || !(unquoted ? /./ : /\d/).test(g.drawn(r, column) ?? '')) return null
        const { left, top } = el.getBoundingClientRect()
        const { x, y } = g.cellPoint(r, column)
        const { strike, call, put } = g.getRow(r)
        return { x: left + x, y: top + y, strike: strike as number, symbol: (column[0] === 'c' ? call : put) as string }
      },
      [column, rows, unquoted] as const
    )
  let at = await cell()
  await expect(async () => {
    at = await cell()
    expect(at).toBeTruthy()
    await page.mouse.move(at!.x, at!.y)
    expect(await cell()).toEqual(at)
  }).toPass({ timeout: 15_000 })
  await page.mouse.click(at!.x, at!.y)
  return at!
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

/** Another device cancels an order: reviewed, then sent. */
export async function phoneCancels(phone: Awaited<ReturnType<typeof pairPhone>>, orderId: string, accountNumber = '5WT00001') {
  const i = await phone.prepareCancel({ accountNumber, orderId, clientRequestId: crypto.randomUUID() })
  return phone.submitIntent({ intentId: i.id, accountNumber })
}

/** The dialog every cancel asks in, once the server has listed the orders; its button sends them. */
export async function confirmCancel(page: Page) {
  const send = page.getByRole('alertdialog').getByRole('button', { name: /^Cancel orders?$/ })
  await expect(send).toBeEnabled()
  return send
}

/**
 * Place an order the way the app does: review it on the server (a frozen,
 * dry-run intent) and then send exactly that intent. Returns `{ ok, outcome,
 * error, intent }`; refusals (read-only, locked, permissions) come back as
 * `ok: false` with the message.
 */
export async function tryPlaceOrder(page: Page, order: Record<string, unknown>) {
  // Even a test expecting a locked submission needs a live account for preview.
  await expect.poll(() => page.evaluate(async () => (await window.tasty.init()).boot.freshness.live)).toBe(true)
  return page.evaluate(async (o) => {
    const t = (window as any).tasty
    try {
      const snap = await t.accountSnapshot()
      const accountNumber = snap.accountNumber ?? snap.selected
      const intent = await t.preview({ accountNumber, order: o, clientRequestId: crypto.randomUUID() })
      if (intent.outcome !== 'reviewed') return { ok: false, outcome: intent.outcome, error: intent.error ?? 'not reviewed', intent }
      const r = await t.submitIntent({ intentId: intent.id, accountNumber })
      return { ok: r.outcome === 'accepted' || r.outcome === 'pending', outcome: r.outcome, error: r.error, intent: r }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }, order)
}

/** Fail setup with the server's message if the order was refused. */
export async function placeOrder(page: Page, order: Record<string, unknown>) {
  const result = await tryPlaceOrder(page, order)
  expect(result.ok, result.error ?? result.outcome).toBe(true)
  return result
}

/** Run the built app without driving it, until it exits by itself (benchmark mode). */
export function runApp(home: string, extra: Record<string, string>): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, TASTY_DESK_HOME: home, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  const args = [join(ROOT, 'out/main/index.js')]
  // Match Playwright's Electron launch on Linux runners without a usable sandbox.
  if (process.platform === 'linux') args.unshift('--no-sandbox')
  // Outside Electron, the package's export is the path of its binary.
  const child = spawn(createRequire(import.meta.url)('electron') as unknown as string, args, { cwd: ROOT, env, timeout: 40_000 })
  let output = ''
  child.stdout.on('data', (d) => (output += d))
  child.stderr.on('data', (d) => (output += d))
  return new Promise((res) => child.on('exit', (code) => res({ code, output })))
}

import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { expectConnected, launch, panel, tryPlaceOrder, runApp, type Launched, type TestHooks } from './app'

// App lock with a scripted Touch ID (TASTY_DESK_TEST_HOOKS, unpackaged builds only).

let a: Launched
test.afterEach(async () => a?.close())

const hooks = <T>(a: Launched, fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>

// By the server's badge: the gear steps aside while the status bar shows an order's result.
const openLock = async (page: Page) => {
  await page.locator('.statusbar .env').click()
  await page.getByRole('tab', { name: 'Lock & Touch ID' }).click()
}

const order = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
const submit = (a: Launched) => tryPlaceOrder(a.page, order)

test('locks at launch, hides the account, unlocks with Touch ID and asks again for orders', async () => {
  a = await launch({ auth: 'wait' })
  const { page } = a
  const lock = page.locator('.lock-screen')
  await expect(lock).toBeVisible()
  await expect(lock).toContainText('Tasty Desk is locked')
  // Nothing of the account is painted behind it.
  await expect(page.locator('.desk')).toBeHidden()
  await expect(page.locator('.titlebar')).toBeHidden()

  // Touch ID is asked for at launch; cancelling keeps it locked.
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(1)
  expect(await hooks(a, (t) => t.prompts[0])).toBe('unlock Tasty Desk')
  await hooks(a, (t) => t.settle!(false))
  await expect(page.locator('.lock-error')).toContainText('Cancelled')
  await expect(lock).toBeVisible()
  // Locked: orders are refused in main, whatever the window does.
  expect((await submit(a)).error).toMatch(/locked/i)

  // Unlock button → Touch ID → the desk.
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(page.getByRole('button', { name: /^Waiting for/ })).toBeDisabled()
  await hooks(a, (t) => t.settle!(true))
  await expect(lock).toHaveCount(0)
  await expect(page.locator('.desk')).toBeVisible()
  await expectConnected(page)
  await expect(panel(page, 'positions').locator('tbody tr').first()).toBeVisible()

  // Every order asks (default): declined → not sent.
  await hooks(a, (t) => (t.auth = 'deny'))
  const denied = await submit(a)
  expect(denied.error).toMatch(/Touch ID was cancelled/)
  expect(await hooks(a, (t) => t.prompts.at(-1))).toMatch(/^send an order: Buy to Open 1 AAPL .*Limit \$1\.00/)

  // "Once per unlock": after unlocking, orders go without another prompt.
  // Weakening the protection takes a Touch ID of its own; declined, nothing changes.
  await openLock(page)
  const perOrder = page.locator('.modal select[name="lock-orders"]')
  await perOrder.selectOption('unlock')
  await expect(page.locator('.modal .error-box')).toContainText('Not changed')
  await expect(perOrder).toHaveValue('every')
  await hooks(a, (t) => (t.auth = 'allow'))
  await perOrder.selectOption('unlock')
  await expect.poll(() => page.evaluate(() => (window as any).tasty.init().then((i: any) => i.boot.lock.settings.orderAuth))).toBe('unlock')
  await expect(perOrder).toHaveValue('unlock')
  await page.locator('.modal').getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Lock Tasty Desk' }).click()
  await expect(lock).toBeVisible()
  await expect(lock).toContainText('stays hidden until you unlock')
  await hooks(a, (t) => (t.auth = 'wait'))
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(page.getByRole('button', { name: /^Waiting for/ })).toBeDisabled()
  await a.app.evaluate(({ powerMonitor }) => {
    powerMonitor.emit('suspend')
    powerMonitor.emit('lock-screen')
  })
  await hooks(a, (t) => t.settle!(true))
  await expect(lock).toContainText('Locked with your screen')
  await page.screenshot({ path: test.info().outputPath('locked-again.png') })
  expect((await submit(a)).error).toMatch(/locked/i)
  await hooks(a, (t) => (t.auth = 'allow'))
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(lock).toHaveCount(0)
  const n = await hooks(a, (t) => t.prompts.length)
  await hooks(a, (t) => (t.auth = 'deny'))
  expect((await submit(a)).ok).toBe(true)
  expect(await hooks(a, (t) => t.prompts.length)).toBe(n)

  // Settings persist; turning the lock off means no lock screen next launch.
  await hooks(a, (t) => (t.auth = 'allow'))
  await openLock(page)
  const enabled = page.locator('.modal input[name="lock-enabled"]')
  await enabled.click()
  await expect(enabled).not.toBeChecked()
  await page.locator('.modal').getByRole('button', { name: 'Close' }).click()
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server, auth: 'wait' })
  await expectConnected(a.page)
  await expect(a.page.locator('.lock-screen')).toHaveCount(0)
  expect(await hooks(a, (t) => t.prompts.length)).toBe(0)
  await a.close()
  await server.stop()
})

test('a lock setting that cannot be saved is refused, not shown as on', async () => {
  a = await launch()
  const { home, server } = a
  const enabled = () => a.page.locator('.modal input[name="lock-enabled"]')
  const open = async () => {
    await expectConnected(a.page)
    await openLock(a.page)
  }
  const inForce = () => a.page.evaluate(() => (window as any).tasty.init().then((i: any) => i.boot.lock.settings.enabled))
  await open()
  await enabled().click()
  await expect.poll(inForce).toBe(false)
  await a.close({ keepHome: true, keepServer: true })

  // Turning it on again while state.json cannot be written: an error, and the box goes back to off.
  a = await launch({ home, server })
  await open()
  const block = join(home, 'state.json.tmp')
  mkdirSync(block)
  await enabled().click()
  await expect(a.page.locator('.modal .error-box')).toContainText('could not be saved')
  await expect(enabled()).not.toBeChecked()
  expect(await inForce()).toBe(false)

  // Once it can be saved it is on, and the next launch is locked.
  rmdirSync(block)
  await enabled().click()
  await expect.poll(inForce).toBe(true)
  await expect(a.page.locator('.modal .error-box')).toHaveCount(0)
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server, auth: 'wait' })
  await expect(a.page.locator('.lock-screen')).toBeVisible()
  await expect(a.page.locator('.desk')).toBeHidden()
  await a.close()
  await server.stop()
})

test('protection cannot change while locked, and loosening it asks for Touch ID (round 3, finding 4)', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  type Api = Record<string, (p?: unknown) => Promise<any>>
  const api = (method: string, patch?: unknown) =>
    page.evaluate(([m, p]) => ((window as any).tasty as Api)[m as string](p).then(() => null, (e: Error) => e.message), [method, patch] as const)
  const state = () =>
    page.evaluate(async () => {
      const t = (window as any).tasty as Api
      const { settings, tokenHint } = await t.agentStatus()
      return {
        lock: (await t.init()).boot.lock.settings,
        readOnly: (await t.settings()).readOnly,
        confirmOrders: (await t.settings()).confirmOrders,
        approval: settings.requireApproval,
        place: settings.permissions['orders:place'],
        accounts: settings.accounts,
        tokenHint
      }
    })
  const prompts = () => hooks(a, (t) => t.prompts.length)
  const n = await prompts()
  const device = (await page.evaluate(() => window.tasty.server())).deviceId

  // Tightening, and agent changes that still need approval per order: no prompt.
  expect(await api('updateSettings', { readOnly: true })).toBeNull()
  expect(await api('updateAgent', { enabled: true, permissions: { 'orders:place': true } })).toBeNull()
  expect(await prompts()).toBe(n)
  const before = await state()
  expect(before).toMatchObject({ readOnly: true, approval: true, place: true })

  // Declined: refused, and nothing changed.
  await hooks(a, (t) => (t.auth = 'deny'))
  expect(await api('updateSettings', { readOnly: false, confirmOrders: false })).toMatch(/not changed/i)
  expect(await api('updateAgent', { requireApproval: false })).toMatch(/not changed/i)
  expect(await prompts()).toBe(n + 2)
  expect(await state()).toEqual(before)

  // Locked: refused without a prompt.
  await hooks(a, (t) => {
    t.auth = 'allow'
    t.lockNow()
  })
  await expect(page.locator('.lock-screen')).toBeVisible()
  for (const [m, p] of [
    ['updateSettings', { readOnly: false }],
    ['updateAgent', { requireApproval: false }],
    ['updateAgent', { accounts: { '5WT00001': true } }],
    ['regenerateAgentToken', undefined],
    ['copyAgent', 'token'],
    ['updateLock', { enabled: false }],
    ['updateLock', { orderAuth: 'unlock' }],
    // The server and this device's key stay too.
    ['pairServer', { link: a.server.pair('all').link }],
    ['forgetServer', undefined]
  ] as const)
    expect(await api(m, p), m).toMatch(/locked/i)
  expect(await prompts()).toBe(n + 2)
  expect(await state()).toEqual(before)
  expect(await page.evaluate(() => window.tasty.server())).toMatchObject({ state: 'connected', deviceId: device })

  // Unlocked and confirmed: applied.
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(page.locator('.lock-screen')).toHaveCount(0)
  expect(await api('updateSettings', { readOnly: false })).toBeNull()
  expect(await api('updateAgent', { requireApproval: false })).toBeNull()
  expect(await hooks(a, (t) => t.prompts.slice(-2))).toEqual([expect.stringMatching(/^turn off read-only mode/), expect.stringMatching(/^let agents .*without your approval/)])
  expect(await state()).toMatchObject({ readOnly: false, approval: false })
})

test('benchmark mode never opens a saved pairing (round 3, finding 6)', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  const r = await runApp(home, { TASTY_BENCH: '1', TASTY_BENCH_WARMUP: '1', TASTY_BENCH_SECONDS: '1', TASTY_BENCH_OUT: home })
  expect(r.output).toMatch(/saved pairing/)
  expect(r.output).not.toContain('BENCH_RESULT')
  expect(r.code).toBe(1)
  // The saved pairing is untouched.
  a = await launch({ home, server })
  await expectConnected(a.page)
  await a.close()
  await server.stop()
})

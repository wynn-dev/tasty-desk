import { expect, test } from '@playwright/test'
import { expectConnected, launch, panel, type Launched, type TestHooks } from './app'

// App lock with a scripted Touch ID (TASTY_DESK_TEST_HOOKS, unpackaged builds only).

let a: Launched
test.afterEach(async () => a?.close())

const hooks = <T>(a: Launched, fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>

const order = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
const submit = (a: Launched) =>
  a.page.evaluate((o) => (window as any).tasty.submit(o).then((r: any) => r, (e: Error) => ({ ok: false, error: e.message })), order)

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
  expect(await hooks(a, (t) => t.prompts.at(-1))).toBe('send an order: buy 1 AAPL limit 1')

  // "Once per unlock": after unlocking, orders go without another prompt.
  await page.locator('.statusbar .env').click()
  await page.locator('.modal select[name="lock-orders"]').selectOption('unlock')
  await page.locator('.modal').getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Lock Tasty Desk' }).click()
  await expect(lock).toBeVisible()
  await expect(lock).toContainText('stays hidden until you unlock')
  await hooks(a, (t) => (t.auth = 'allow'))
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(lock).toHaveCount(0)
  const n = await hooks(a, (t) => t.prompts.length)
  await hooks(a, (t) => (t.auth = 'deny'))
  expect((await submit(a)).ok).toBe(true)
  expect(await hooks(a, (t) => t.prompts.length)).toBe(n)

  // Settings persist; turning the lock off means no lock screen next launch.
  await page.locator('.statusbar .env').click()
  await page.locator('.modal input[name="lock-enabled"]').uncheck()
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

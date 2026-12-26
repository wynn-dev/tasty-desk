import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, placeOrder, showTab, type Launched, type LaunchOptions } from './app'

// Updating the app from a release page of the test's own, up to what macOS would be given. Which release counts, and what is refused: tests/updates.test.ts.

let a: Launched
let github: Server | undefined
test.afterEach(async () => {
  await a?.close()
  github?.close()
  github = undefined
})

/** The answer to the list of releases: a version to find, none, or an error. */
let newest: string | null | number
let source = ''
async function release() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  let base = ''
  github = createServer((q, r) => {
    // the system's language stays here
    if (q.headers['accept-language'] !== 'en') return void r.writeHead(400).end()
    if (typeof newest === 'number') return void r.writeHead(newest).end()
    const name = `Tasty-Desk-${newest}-${process.arch}.zip`
    const zip = `Tasty Desk ${newest}`
    const list = Buffer.from(`# Tasty Desk ${newest}\n${createHash('sha256').update(zip).digest('hex')}  ${name}\n`)
    const files: Record<string, string | Buffer> = { [name]: zip, SHA256SUMS: list, 'SHA256SUMS.sig': sign(null, list, privateKey).toString('base64') }
    if (q.url !== '/releases') return void r.end(files[q.url!.slice(1)])
    r.end(JSON.stringify(newest ? [{ tag_name: `v${newest}`, draft: false, prerelease: false, assets: Object.keys(files).map((name) => ({ name, state: 'uploaded', size: 20, browser_download_url: `${base}/${name}` })) }] : []))
  })
  await new Promise<void>((done) => github!.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`
  source = JSON.stringify({ releases: `${base}/releases`, key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })
}
const open = async (opts: LaunchOptions = {}) => {
  a = await launch({ ...opts, env: { TASTY_DESK_TEST_UPDATES: source } })
  await expectConnected(a.page)
}
const item = () => a.page.locator('.statusbar').getByRole('button', { name: 'Update', exact: true })
const box = () => a.page.getByRole('dialog', { name: 'Updates' })
const choose = () => a.app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('update')!.click())
const staged = () => a.app.evaluate(() => (globalThis as any).__tastyTest.staged as string[])
/** The app went by itself; the profile stays. */
const gone = async (press: () => Promise<void>) => {
  const exit = new Promise<void>((done) => a.app.process().once('exit', () => done()))
  await press().catch(() => {}) // the page can go before the click is answered
  await exit
}

test('found by itself: one quiet item, its box, and a restart that keeps the desk', async () => {
  newest = '99.0.1'
  await release()
  await open()
  const { page } = a
  await expect(item()).toHaveCount(0)
  await expect(item()).toBeVisible({ timeout: 25_000 })
  await expect(box()).toHaveCount(0)
  expect(await staged()).toEqual(['Tasty Desk 99.0.1'])
  expect(a.app.windows()).toHaveLength(1)

  await item().click()
  await expect(box()).toContainText(/Mac app1\.0\.0 → 99\.0\.1/)
  await expect(box()).toContainText('Ready. It is installed when you quit Tasty Desk')
  await expect(box().getByRole('link', { name: 'What’s new' })).toHaveAttribute('href', 'https://github.com/wynn-dev/tasty-desk/releases/tag/v99.0.1')
  await page.keyboard.press('Escape')
  await expect(box()).toHaveCount(0)

  // a window of its own, and a symbol the ticket only follows: neither is in the way
  const opened = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))
  await expect(panel(await opened, 'orders')).toBeAttached()
  await item().click()
  await gone(() => box().getByRole('button', { name: 'Update', exact: true }).click())
  await open({ server: a.server, home: a.home })
  await expect.poll(() => a.app.windows().length).toBe(2)
})

test('the menu answers, and one setting turns looking by itself off', async () => {
  newest = null
  await release()
  await open()
  await choose()
  await expect(box()).toContainText('Up to date.')
  await box().getByRole('checkbox', { name: 'Update automatically' }).uncheck()
  newest = 503
  await box().getByRole('button', { name: 'Check now' }).click()
  await expect(box()).toContainText('GitHub did not answer as expected. Try again later.')
  await expect(item()).toHaveCount(0)
  await a.close({ keepHome: true, keepServer: true })

  newest = '99.0.1'
  await open({ server: a.server, home: a.home })
  await a.page.waitForTimeout(17_000)
  await expect(item()).toHaveCount(0)
  await choose()
  await expect(box().getByRole('checkbox')).not.toBeChecked()
  await expect(box()).toContainText('Ready.')
  await expect(item()).toBeVisible()
})

test('a failed look by itself says nothing', async () => {
  newest = 503
  await release()
  await open()
  await a.page.waitForTimeout(17_000)
  expect(await a.page.evaluate(async () => (await window.tasty.init()).boot.update.step)).toBe('failed')
  await expect(item()).toHaveCount(0)
  await expect(box()).toHaveCount(0)
})

test('unsent input in a ticket or in Orders is asked about first, and nothing is sent', async () => {
  newest = '99.0.1'
  await release()
  await open()
  const { page } = a
  await choose()
  await expect(box()).toContainText('Ready.')
  await page.keyboard.press('Escape')

  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] })
  const orders = () => a.page.evaluate(async () => (await window.tasty.init()).boot.account.orders.map((o) => `${o.id} ${o.status} ${o.price}`))
  await expect.poll(orders).toHaveLength(1)
  const before = await orders()
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('label', { hasText: 'Quantity' }).locator('input').fill('37')
  await item().click()
  const press = (name: string) => box().getByRole('button', { name, exact: true }).click()
  // the second click of a double-click, by a hand, is no answer to the question
  await box().getByRole('button', { name: 'Update', exact: true }).dblclick({ delay: 100 })
  await expect(box()).toContainText('has input that was not sent. A restart clears it.')
  await expect(box().getByRole('button', { name: 'Restart anyway' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(ticket.locator('label', { hasText: 'Quantity' }).locator('input')).toHaveValue('37')
  expect(await orders()).toEqual(before)

  // the question comes anew each time; then the owner decides
  await item().click()
  await press('Update')
  await gone(() => press('Restart anyway'))
  await open({ server: a.server, home: a.home })
  await expect.poll(orders).toEqual(before)

  // so is a price being changed in Orders
  await choose()
  await expect(box()).toContainText('Ready.')
  await a.page.keyboard.press('Escape')
  await showTab(a.page, 'Orders')
  const change = panel(a.page, 'orders').getByTitle('Click to change the limit price')
  await change.click()
  await item().click()
  await press('Update')
  await expect(box()).toContainText('has input that was not sent')
  await a.page.keyboard.press('Escape')
  await panel(a.page, 'orders').getByRole('textbox', { name: 'New limit price' }).press('Escape')
  await expect(change).toBeVisible()
  await item().click()
  await gone(() => press('Update'))
})

test('an order on its way is asked about, and is not sent once the restart began', async () => {
  newest = '99.0.1'
  await release()
  // the send waits for Touch ID
  await open()
  const { page } = a
  await choose()
  await expect(box()).toContainText('Ready.')
  await a.app.evaluate(() => void ((globalThis as any).__tastyTest.auth = 'wait'))
  await page.keyboard.press('Escape')
  const intent = await page.evaluate(async () => {
    const { boot } = await window.tasty.init()
    return window.tasty.preview({ accountNumber: boot.account.selected!, clientRequestId: crypto.randomUUID(), operation: 'place', order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] } } as any)
  })
  expect(intent.outcome).toBe('reviewed')
  await page.evaluate((i) => void (window as any).tasty.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).catch(() => {}), intent)
  await item().click()
  await box().getByRole('button', { name: 'Update', exact: true }).click()
  await expect(box()).toContainText('An order, change or cancel is being sent.')
  await gone(() => box().getByRole('button', { name: 'Restart anyway' }).click())
  await open({ server: a.server, home: a.home })
  expect(await a.page.evaluate(async () => JSON.stringify((await window.tasty.init()).boot.account.orders))).not.toContain('AAPL')
})

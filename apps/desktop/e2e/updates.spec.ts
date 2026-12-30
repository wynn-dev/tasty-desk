import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { EVT } from '../src/shared/ipc'
import { expectConnected, launch, pairPhone, panel, pickSymbol, placeOrder, showTab, type Launched, type LaunchOptions } from './app'
import { updateProxy } from './updateProxy'

// Updating the app from a release page of the test's own, up to what macOS would be given. Which release counts, and what is refused: tests/updates.test.ts.

let a: Launched
let github: Server | undefined
let proxy: Awaited<ReturnType<typeof updateProxy>> | undefined
test.afterEach(async () => {
  await a?.close()
  if (proxy) await Promise.all([proxy.stop(), a.server.stop()])
  proxy = undefined
  changed = false
  zipHeld = undefined
  github?.close()
  github = undefined
})

/** The answer to the list of releases: a version to find, none, or an error. */
let newest: string | null | number
let source = ''
/** The file is not the one the signed list names. */
let changed = false
/** The file does not come before this is over. */
let zipHeld: Promise<void> | undefined
async function release() {
  github?.close()
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  let base = ''
  github = createServer((q, r) => {
    // the system's language stays here
    if (q.headers['accept-language'] !== 'en') return void r.writeHead(400).end()
    if (typeof newest === 'number') return void r.writeHead(newest).end()
    const name = `Tasty-Desk-${newest}-${process.arch}.zip`
    const zip = `Tasty Desk ${newest}`
    const list = Buffer.from(`# Tasty Desk ${newest}\n${createHash('sha256').update(zip).digest('hex')}  ${name}\n`)
    const files: Record<string, string | Buffer> = { [name]: changed ? `${zip}!` : zip, 'tdsrv-linux-x64': 'server', SHA256SUMS: list, 'SHA256SUMS.sig': sign(null, list, privateKey).toString('base64') }
    if (q.url !== '/releases') return void Promise.resolve(q.url!.endsWith('.zip') && zipHeld).then(() => r.end(files[q.url!.slice(1)]))
    r.end(JSON.stringify(newest ? [{ tag_name: `v${newest}`, draft: false, prerelease: false, assets: Object.keys(files).map((name) => ({ name, state: 'uploaded', size: 20, browser_download_url: `${base}/${name}` })) }] : []))
  })
  await new Promise<void>((done) => github!.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`
  source = JSON.stringify({ releases: `${base}/releases`, key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })
}
const open = async (opts: LaunchOptions = {}) => {
  a = await launch({ ...opts, env: { TASTY_DESK_TEST_UPDATES: source, ...opts.env } })
  await expectConnected(a.page)
}
/** Once it went: as the version it was to install. */
const reopen = () => open({ server: a.server, home: a.home, env: { TASTY_DESK_TEST_VERSION: newest as string } })
const item = () => a.page.locator('.statusbar').getByRole('button', { name: 'Update', exact: true })
const box = () => a.page.getByRole('tabpanel', { name: 'Updates' })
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
  await reopen()
  await expect.poll(() => a.app.windows().length).toBe(2)
  // in whichever window: nothing is said of a failed install
  expect((await a.page.evaluate(() => window.tasty.init())).boot.updates.app).toMatchObject({ version: '99.0.1', step: 'idle' })
  for (const w of a.app.windows()) await expect(w.getByRole('dialog')).toHaveCount(0)
})

test('a restart that did not bring the new version says so, once, with what to do', async () => {
  newest = '99.0.1'
  await release()
  await open()
  await choose()
  await gone(() => box().getByRole('button', { name: 'Update', exact: true }).click())
  await open({ server: a.server, home: a.home })
  await expect(box()).toContainText(/1\.0\.0 → 99\.0\.1/)
  await expect(box()).toContainText('macOS did not install the new version. The old one runs, with everything as it was. Try again, or install the new version by hand from its release page.')
  await box().getByRole('button', { name: 'Try again' }).click()
  await expect(box()).toContainText('Ready.')
  // after an ordinary quit nobody asked: only the item says so
  await a.close({ keepHome: true, keepServer: true })
  await open({ server: a.server, home: a.home })
  await expect(item()).toBeVisible()
  await expect(box()).toHaveCount(0)
  await item().click()
  await expect(box()).toContainText('macOS did not install the new version.')
  // told once
  await a.close({ keepHome: true, keepServer: true })
  await open({ server: a.server, home: a.home })
  await expect(item()).toHaveCount(0)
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
  expect(await a.page.evaluate(async () => (await window.tasty.init()).boot.updates.app.step)).toBe('failed')
  await expect(item()).toHaveCount(0)
  await expect(box()).toHaveCount(0)
})

test('a newer version that is refused: nothing opens, and the quiet item says why and what to do', async () => {
  newest = '99.0.1'
  changed = true
  await release()
  await open()
  await expect(item()).toBeVisible({ timeout: 25_000 })
  await expect(box()).toHaveCount(0)
  await item().click()
  await expect(box()).toContainText('The new version was refused. It is not exactly what was released for Tasty Desk. Nothing was installed.')
  await expect(box().getByRole('button', { name: 'Try again' })).toBeVisible()
  expect(await staged()).toEqual([])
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
  await reopen()
  await expect.poll(orders).toEqual(before)

  // so is a price being changed in Orders
  newest = '99.0.2'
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
  await reopen()
  expect(await a.page.evaluate(async () => JSON.stringify((await window.tasty.init()).boot.account.orders))).not.toContain('AAPL')
})

test('input that only one window holds counts in every window', async () => {
  newest = '99.0.1'
  await release()
  await open()
  const { page } = a
  await choose()
  await expect(box()).toContainText('Ready.')
  await page.keyboard.press('Escape')
  const asks = async (from: Page) => expect(await from.evaluate(() => window.tasty.updateNow([], 'app'))).toEqual(['draft'])
  const opened = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))
  const other = await opened
  await expect(panel(other, 'orders')).toBeAttached()

  // an order line dragged on the chart, and its review
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] })
  const first = () => page.evaluate(async () => (await window.tasty.init()).boot.account.orders[0]?.id)
  await expect.poll(first).toBeTruthy()
  const id = await first()
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'AAPL')
  const dialog = page.getByRole('alertdialog', { name: 'Change order price?' })
  await expect(async () => {
    await chart.locator('.chart-canvas').evaluate((el, id) => (el as any).__engine.opts.onOrderDrag(id, 1.5, [id]), id)
    await expect(dialog.locator('.frozen-change')).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 20_000 })
  await asks(other)
  await expect(dialog.getByRole('button', { name: /^Change to / })).toBeEnabled()

  // An update expires the review even when the working order itself has not changed.
  const reviewId = await dialog.locator('.frozen-change').getAttribute('data-intent')
  const review = await page.evaluate(async (id) => (await window.tasty.intents()).find((i) => i.id === id)!, reviewId)
  expect(review.outcome).toBe('reviewed')
  await (await a.app.browserWindow(page)).evaluate((w, { channel, data }) => w.webContents.send(channel, data), {
    channel: EVT.intent, data: { ...review, outcome: 'expired', review: 'expired', updatedAt: review.updatedAt + 1 }
  })
  await expect(dialog).toHaveCount(0)
  await expect(chart.locator('.chart-notice')).toContainText('expired')
  expect(await page.evaluate(async () => (await window.tasty.init()).boot.account.orders[0]?.price)).toBe(1)

  // two orders on one line, dragged: the price waits for which of them
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'GTC', price: 1, priceEffect: 'Debit', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] })
  const ids = () => page.evaluate(async () => (await window.tasty.init()).boot.account.orders.map((o) => o.id))
  await expect.poll(async () => (await ids()).length).toBe(2)
  const which = page.getByRole('dialog', { name: 'Which order?' })
  await expect(async () => {
    await chart.locator('.chart-canvas').evaluate((el, ids) => (el as any).__engine.opts.onOrderDrag(ids[0], 1.5, ids), await ids())
    await expect(which).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 20_000 })
  await asks(other)
  await expect(which).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(which).toHaveCount(0)

  // a symbol typed in a ticket that follows nothing
  const ticket = panel(page, 'ticket')
  await ticket.getByRole('button', { name: /^Link group/ }).click()
  await ticket.getByRole('button', { name: 'none', exact: true }).click()
  await expect(ticket.getByRole('button', { name: 'Link group none' })).toBeVisible()
  await pickSymbol(ticket, 'AAPL')
  await asks(other)

  // an order that was refused before it went out: what was typed is still there
  await a.app.evaluate(async () => {
    const c = (globalThis as any).__tastyTest.client()
    const call = c.call.bind(c)
    const RpcError = await call('no.such.method', {}).catch((e: Error) => e.constructor)
    c.call = async (method: string, ...rest: unknown[]) => {
      if (method === 'orders.preview') throw new RpcError('invalid', 'Refused')
      return call(method, ...rest)
    }
  })
  await page.evaluate(() => window.tasty.updateSettings({ confirmOrders: false }))
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.getByRole('button', { name: /^New order/ })).toHaveAttribute('title', /^This order was not sent\./)
  await asks(other)
})

/** An order on its way while the server is not connected to tastytrade: it is tried again and again. */
async function keepTrying() {
  const { page } = a
  await a.app.evaluate(async () => {
    const t = (globalThis as any).__tastyTest
    const c = t.client()
    const call = c.call.bind(c)
    const RpcError = await call('no.such.method', {}).catch((e: Error) => e.constructor)
    Object.assign(t, { down: true, tried: 0, out: 0 })
    c.call = async (method: string, ...rest: unknown[]) => {
      if (method === 'orders.submit' && t.down) {
        t.tried++
        throw new RpcError('not_connected', 'Not connected to tastytrade')
      }
      if (method === 'orders.submit') t.out++
      return call(method, ...rest)
    }
  })
  await page.evaluate(async () => {
    const { boot } = await window.tasty.init()
    const i = await window.tasty.preview({ accountNumber: boot.account.selected!, clientRequestId: crypto.randomUUID(), operation: 'place', order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] } } as any)
    void window.tasty.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }, undefined as any).catch(() => {})
  })
  const count = (what: 'tried' | 'out') => a.app.evaluate((_e, w) => (globalThis as any).__tastyTest[w] as number, what)
  await expect.poll(() => count('tried')).toBeGreaterThan(1)
  return count
}

test('an order that waits for the server is not sent once the restart began, even if the server is back', async () => {
  newest = '99.0.1'
  await release()
  await open()
  const { page } = a
  await choose()
  await expect(box()).toContainText('Ready.')
  const count = await keepTrying()
  await box().getByRole('button', { name: 'Update', exact: true }).click()
  await expect(box()).toContainText('An order, change or cancel is being sent. What has not gone out yet will not be sent')
  // a window slow to close, and the connection comes back meanwhile
  await a.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].once('close', (e) => {
      e.preventDefault()
      ;(globalThis as any).__tastyTest.down = false
    })
  })
  await box().getByRole('button', { name: 'Restart anyway' }).click()
  await page.waitForTimeout(3000)
  expect(await count('out')).toBe(0)
  await gone(() => a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()))
  await reopen()
  expect(await a.page.evaluate(async () => JSON.stringify((await window.tasty.init()).boot.account.orders))).not.toContain('AAPL')
})

// The server's half, from a stand-in that says what a server with this version would.

const env = () => a.page.locator('.statusbar .env')
const half = (name: string) => box().getByRole('region', { name })
const button = (name: string) => box().getByRole('button', { name, exact: true })
async function openWith(...[version, state, permissions]: [string, Parameters<typeof updateProxy>[2], string?]) {
  await release()
  const server = await startSimServer()
  proxy = await updateProxy(server, version, state)
  await open({ server, env: proxy.env(permissions) })
  return proxy
}

test('one button updates the server, waits until it is back, then the app', async () => {
  newest = '99.0.1'
  // the server has it ready and keeps it for the weekend
  const server = await openWith('99.0.0', { state: 'waiting', latest: '99.0.1', reason: 'It installs by itself this weekend.' })
  await expect(item()).toBeVisible()
  await choose()
  await expect(half('Server')).toContainText('Ready. It installs by itself this weekend. The button below installs it now.')
  await expect(half('Mac app')).toContainText('1.0.0 → 99.0.1')
  await expect(half('Mac app')).toContainText('Ready.')
  await expect(half('Server')).toContainText('99.0.0 → 99.0.1')
  await expect(box()).toContainText('Server and app restart for a moment.')
  // the one switch is this app's; of the server it is said
  await expect(half('Mac app').getByRole('checkbox', { name: 'Update automatically' })).toBeChecked()
  await expect(box().getByRole('checkbox')).toHaveCount(1)
  await expect(half('Server')).toContainText('Automatic updates: on. autoUpdate in its config.json turns them off.')
  server.onPress(() => server.set({ state: 'waiting', requested: true, reason: 'An order is being sent.' }))
  await button('Update both').click()
  await expect(half('Server')).toContainText('An order is being sent.')
  await expect(half('Mac app')).toContainText('It is installed once the server is done.')
  await expect(button('Updating…')).toBeDisabled()

  server.set({ state: 'installing', reason: undefined })
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  await expect(half('Server')).toContainText('It restarts and comes back by itself')
  await a.page.waitForTimeout(1200)
  await expect(a.page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0)
  expect(server.asked.filter((m) => m === 'server.update')).toHaveLength(1)
  await gone(async () => server.back('99.0.1', { state: 'current', last: { from: '99.0.0', to: '99.0.1', at: 1, result: 'updated' } }))
})

test('what is typed while the server updates is asked about before the app restarts', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  const { page } = a
  const popTicket = async (symbol: string) => {
    const opened = a.app.waitForEvent('window')
    await page.evaluate(() => window.tasty.popout({ component: 'ticket', params: { link: 'none' } }, 200, 200))
    const ticket = panel(await opened, 'ticket')
    await pickSymbol(ticket, symbol)
    return ticket
  }
  await popTicket('MSFT')
  await item().click()
  await expect(half('Mac app')).toContainText('Ready.')
  server.onPress(() => server.set({ state: 'waiting', requested: true, reason: 'An order is being sent.' }))
  // the server's restart clears no ticket, so there is nothing to ask yet
  await button('Update both').click()
  await expect(button('Updating…')).toBeDisabled()
  const later = await popTicket('AMD')
  server.set({ state: 'installing', reason: undefined })
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  server.back('99.0.1', { state: 'current', last: { from: '99.0.0', to: '99.0.1', at: 1, result: 'updated' } })
  await expect(box()).toContainText('has input that was not sent. A restart clears it.', { timeout: 40_000 })
  await expect(half('Server')).toContainText('Up to date.')
  await expect(later).toContainText('AMD')
  await gone(() => button('Restart anyway').click())
})

test('an OK given before the server updates does not count after it', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1', automatic: false })
  const { page } = a
  await choose()
  await expect(half('Mac app')).toContainText('Ready.')
  await expect(half('Server')).toContainText('Automatic updates: off, by autoUpdate in its config.json.')
  await page.keyboard.press('Escape')
  server.onPress(() => server.set({ state: 'waiting', requested: true }))
  const said = page.evaluate(() => window.tasty.updateNow(['draft', 'unsaved', 'sending']))
  said.catch(() => {}) // the app is gone
  await expect.poll(() => server.asked).toContain('server.update')
  const ticket = panel(page, 'ticket')
  await ticket.getByRole('button', { name: /^Link group/ }).click()
  await ticket.getByRole('button', { name: 'none', exact: true }).click()
  await pickSymbol(ticket, 'AMD')
  server.set({ state: 'current', requested: false, last: { from: '99.0.0', to: '99.0.1', at: 1, result: 'updated' } })
  expect(await said).toEqual(['draft'])
  await expect(ticket).toContainText('AMD')
  await expect(item()).toBeVisible()
})

/** Close in Positions, on the server's stand-in. */
async function stageClose(symbol: RegExp) {
  await showTab(a.page, 'Positions')
  await panel(a.page, 'positions').locator('tbody tr', { hasText: symbol }).first().getByRole('button', { name: 'Close' }).click()
  return panel(a.page, 'ticket')
}
const updated = { from: '99.0.0', to: '99.0.1', at: 1, result: 'updated' } as const

test('a close that was not sent is kept through the update of the server, and asked about before the app restarts', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  const ticket = await stageClose(/^AAPL/)
  const quantity = ticket.getByRole('textbox', { name: /^Quantity/ })
  await quantity.fill('37')
  await item().click()
  await expect(half('Mac app')).toContainText('Ready.')
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update both').click()
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  await expect(ticket).toContainText('The server is updating')
  await expect(quantity).toHaveValue('37')
  server.back('99.0.1', { state: 'current', last: updated })
  await expect(box()).toContainText('has input that was not sent. A restart clears it.', { timeout: 40_000 })
  await expect(quantity).toHaveValue('37')
  await gone(() => button('Restart anyway').click())
})

test('a close is cleared after the update of the server if its position changed meanwhile', async () => {
  newest = null
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  const phone = await pairPhone(a.server, 'all')
  const ticket = await stageClose(/^AAPL/)
  await expect(ticket.locator('.legs')).toContainText('AAPL')
  await item().click()
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update').click()
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  const accountNumber = '5WT00001'
  const i = await phone.preview({ accountNumber, order: { orderType: 'Market', timeInForce: 'Day', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Sell to Close', quantity: 1 }] } })
  expect((await phone.submitIntent({ accountNumber, intentId: i.id })).outcome).toBe('accepted')
  await expect(ticket.locator('.legs')).toContainText('AAPL')
  server.back('99.0.1', { state: 'current', last: updated })
  await expect(ticket).toContainText('The position changed since Close was clicked', { timeout: 40_000 })
})

test('an order that is tried again is asked about before the server is updated, and then not sent, however long that waits', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  await choose()
  await expect(half('Mac app')).toContainText('Ready.')
  const count = await keepTrying()
  server.onPress(() => server.set({ state: 'waiting', requested: true, reason: 'Pressed.' }))
  await button('Update both').click()
  await expect(box()).toContainText('An order, change or cancel is being sent.')
  expect(server.asked).not.toContain('server.update')
  const before = await count('tried')
  await expect.poll(() => count('tried')).toBeGreaterThan(before)
  await button('Restart anyway').click()
  await expect(half('Server')).toContainText('Pressed.')
  // tastytrade is back while the server still waits
  await a.app.evaluate(() => void ((globalThis as any).__tastyTest.down = false))
  await a.page.waitForTimeout(3000)
  expect(await count('out')).toBe(0)
  // an order of after that is sent as ever
  await placeOrder(a.page, { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ symbol: 'MSFT', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] })
  const orders = () => a.page.evaluate(async () => JSON.stringify((await window.tasty.init()).boot.account.orders))
  await expect.poll(orders).toContain('MSFT')
  expect(await orders()).not.toContain('AAPL')
})

test('turning automatic updates off during a download keeps the available version in sight', async () => {
  newest = '99.0.1'
  let come = () => {}
  zipHeld = new Promise((done) => (come = done))
  await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  await item().click()
  await expect(half('Mac app')).toContainText('Downloading…')
  await box().getByRole('checkbox', { name: 'Update automatically' }).uncheck()
  come()
  await expect(half('Mac app')).toContainText('Available. Not downloaded yet.')
  await expect(half('Mac app')).toContainText('1.0.0 → 99.0.1')
  expect(await staged()).toEqual([])
})

test('the server waits for the app’s download, which stays in sight', async () => {
  newest = '99.0.1'
  let come = () => {}
  zipHeld = new Promise((done) => (come = done))
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  await item().click()
  await expect(half('Mac app')).toContainText('Downloading…')
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update both').click()
  await expect(button('Updating…')).toBeDisabled()
  await expect(half('Mac app')).toContainText('Downloading…')
  await expect(half('Server')).toContainText('It follows once the Mac app is downloaded.')
  await expect(item()).toBeVisible()
  expect(server.asked).not.toContain('server.update')
  come()
  await expect(half('Mac app')).toContainText('It is installed once the server is done.')
  server.go()
  await gone(async () => server.back('99.0.1', { state: 'current', last: updated }))
})

test('the app alone, pressed while it is still downloading, restarts once it can', async () => {
  newest = '99.0.1'
  let come = () => {}
  zipHeld = new Promise((done) => (come = done))
  const server = await openWith('99.0.0', { state: 'failed', latest: '99.0.1', reason: 'No space.' })
  await item().click()
  await expect(half('Mac app')).toContainText('Downloading…')
  await button('Update the app').click()
  await expect(button('Updating…')).toBeDisabled()
  await gone(async () => come())
  expect(server.asked).not.toContain('server.update')
})

for (const what of ['paired with another server', 'without its server'])
  test(`${what} by the time the app is downloaded: nothing is updated`, async () => {
    newest = '99.0.1'
    let come = () => {}
    zipHeld = new Promise((done) => (come = done))
    const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
    await item().click()
    await expect(half('Mac app')).toContainText('Downloading…')
    await button('Update both').click()
    await expect(half('Server')).toContainText('It follows once the Mac app is downloaded.')
    if (what === 'without its server') {
      server.go()
      await expect(half('Server')).toContainText('Not connected.')
      come()
      await expect(box()).toContainText('Nothing was updated or restarted.')
      // now it is about the app alone
      return gone(() => button('Update').click())
    }
    const sim = await startSimServer()
    const other = await updateProxy(sim, '99.0.0', { state: 'available', latest: '99.0.1' })
    try {
      // the window loads anew once it is paired, and the box closes with it
      await a.page.evaluate((link) => window.tasty.pairServer({ link }), other.env().TASTY_DESK_PAIR).catch(() => {})
      await expect.poll(() => other.asked).toContain('server.updateStatus')
      come()
      await item().click()
      await expect(half('Mac app')).toContainText('Ready.')
      await expect(button('Update both')).toBeVisible()
      await a.page.waitForTimeout(1000)
      expect([...server.asked, ...other.asked]).not.toContain('server.update')
    } finally {
      await other.stop()
      await sim.stop()
    }
  })

test('no longer allowed to trade by the time the app is downloaded: that is said, not a lost connection, and nothing is updated', async () => {
  newest = '99.0.1'
  let come = () => {}
  zipHeld = new Promise((done) => (come = done))
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  await item().click()
  await expect(half('Mac app')).toContainText('Downloading…')
  await button('Update both').click()
  await expect(half('Server')).toContainText('It follows once the Mac app is downloaded.')
  const [device] = JSON.parse(a.server.cli(['devices', 'list', '--json']))
  a.server.cli(['devices', 'deny', device.id, 'trade'])
  await expect(half('Server')).toContainText('This device may only look.')
  come()
  // the button is back, for the app alone, so the press is over
  await expect(button('Update')).toBeVisible()
  await expect(half('Mac app')).toContainText('Ready.')
  await expect(half('Server')).toContainText('This device may only look.')
  await expect(box().locator('.error-box')).toHaveCount(0)
  expect(server.asked).not.toContain('server.update')
})

test('why the server was not updated is still said when the item is opened again', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  // a look clears it on the server
  server.onCheck(() => server.set({ state: 'available', reason: undefined, fix: undefined }))
  await item().click()
  await expect(half('Mac app')).toContainText('Ready.')
  server.onPress(() => server.set({ state: 'downloading', requested: true }))
  await button('Update both').click()
  await expect.poll(() => server.asked).toContain('server.update')
  await a.page.keyboard.press('Escape')
  await expect(box()).toHaveCount(0)
  server.set({ state: 'failed', requested: false, reason: 'The disk is too full.', fix: 'Free some space.' })
  await item().click()
  await a.page.waitForTimeout(1500)
  await expect(half('Server')).toContainText('The disk is too full. Free some space.')
  await expect(button('Update the app')).toBeVisible()
})

test('what only one half has found yet, the other looks for when the item is opened', async () => {
  // the app was first
  newest = '99.0.1'
  let server = await openWith('99.0.0', { state: 'current' })
  server.onCheck(() => server.set({ state: 'available', latest: '99.0.1' }))
  await expect(item()).toBeVisible({ timeout: 25_000 })
  await item().click()
  await expect(half('Server')).toContainText('99.0.0 → 99.0.1')
  await expect(button('Update both')).toBeVisible()
  await a.close()
  await server.stop()
  await a.server.stop()

  // the server was first
  newest = null
  server = await openWith('99.0.0', { state: 'current' })
  await expect.poll(() => a.page.evaluate(async () => (await window.tasty.init()).boot.updates.app.step), { timeout: 30_000 }).toBe('current')
  newest = '99.0.1'
  server.set({ state: 'available', latest: '99.0.1' })
  await item().click()
  await expect(half('Mac app')).toContainText('1.0.0 → 99.0.1')
  await expect(button('Update both')).toBeVisible()
})

test('a press looks again before it decides what to update', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'current' })
  await expect(item()).toBeVisible({ timeout: 25_000 })
  await item().click()
  await expect(half('Mac app')).toContainText('Ready.')
  await expect.poll(() => server.asked).toContain('server.checkUpdate')
  server.onCheck(() => server.set({ state: 'available', latest: '99.0.1' }))
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update').click()
  await expect.poll(() => server.asked).toContain('server.update')
  server.go()
  await gone(async () => server.back('99.0.1', { state: 'current', last: updated }))
})

test('with automatic updates off, opening the item downloads nothing, and the server can go alone', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'waiting', latest: '99.0.1', reason: 'It installs by itself this weekend.' })
  await a.page.evaluate(() => window.tasty.setAutoUpdate(false))
  await item().click()
  await expect(half('Mac app')).toContainText('1.0.0 → 99.0.1')
  await expect(half('Mac app')).toContainText('Available. Not downloaded yet.')
  await expect(button('Update both')).toBeVisible()
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update the server').click()
  await expect.poll(() => server.asked).toContain('server.update')
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  server.back('99.0.1', { state: 'current', last: updated })
  await expect(half('Server')).toContainText('Up to date.', { timeout: 40_000 })
  await expect(half('Mac app')).toContainText('Available. Not downloaded yet.')
  expect(await staged()).toEqual([])
  // now the app, as it is asked for
  await gone(() => button('Update').click())
})

test('a server that could not look says so, and the app goes alone only when told to', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'unknown' })
  server.onCheck(() => 'The server did not answer in time.')
  await expect(item()).toBeVisible({ timeout: 25_000 })
  // pressed before anything is known of the server
  expect(await a.page.evaluate(() => window.tasty.updateNow([]))).toEqual([])
  await item().click()
  await expect(half('Server')).toContainText('Could not find out whether there is a newer version. The server did not answer in time. Try again.')
  await button('Try both again').click()
  await expect(button('Try both again')).toBeVisible()
  await a.page.waitForTimeout(1000)
  await expect(half('Mac app')).toContainText('Ready.')
  expect(server.asked).not.toContain('server.update')
  await gone(() => button('Update the app').click())
})

test('a server that was up to date and then could not look, or was lost, keeps the app from going alone too', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'current' })
  await expect(item()).toBeVisible({ timeout: 25_000 })
  await item().click()
  await expect(half('Mac app')).toContainText('Ready.')
  await expect(half('Server')).toContainText('Up to date.')
  await expect.poll(() => server.asked).toContain('server.checkUpdate')
  server.onCheck(() => 'The server did not answer in time.')
  await button('Update').click()
  await expect(half('Server')).toContainText('Could not find out whether there is a newer version.')
  await expect(button('Update the app')).toBeVisible()
  // found by the next look, but the connection goes before that is said
  server.onCheck(() => {
    server.go()
  })
  await button('Try both again').click()
  await expect(box().locator('.error-box')).toContainText('The connection to the server was lost before its update began. Nothing was updated or restarted.')
  expect(server.asked).not.toContain('server.update')
})

test('with automatic updates off, a server whose update failed can be tried again with the app, alone, or be left out', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'failed', latest: '99.0.1', reason: 'The disk is too full.', fix: 'Free some space.' })
  await a.page.evaluate(() => window.tasty.setAutoUpdate(false))
  await item().click()
  await expect(half('Mac app')).toContainText('Available. Not downloaded yet.')
  await expect(box().locator('.update-foot button')).toHaveText(['Try both again', 'Server only', 'App only'])
  server.onPress(() => server.set({ state: 'installing', requested: true, reason: undefined, fix: undefined }))
  await button('Try both again').click()
  await expect.poll(() => server.asked, { timeout: 30_000 }).toContain('server.update')
  server.go()
  await gone(async () => server.back('99.0.1', { state: 'current', last: updated }))
})

test('a server that went back leaves the app as it is, and the app can go alone', async () => {
  newest = '99.0.1'
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  await choose()
  await expect(half('Mac app')).toContainText('Ready.')
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update both').click()
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  server.back('99.0.0', { state: 'available', latest: '99.0.1', last: { from: '99.0.0', to: '99.0.1', at: 1, result: 'went_back', reason: 'It did not answer within a minute.' } })
  await expect(half('Server')).toContainText('99.0.1 did not start, so 99.0.0 runs again. It did not answer within a minute.', { timeout: 40_000 })
  await expect(env()).toHaveText('SIMULATOR')
  await expect(button('Try both again')).toBeVisible()
  await gone(() => button('Update the app').click())
})

test('only the server has something newer: it is updated, and the app stays open', async () => {
  newest = null
  const server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' })
  await expect(item()).toBeVisible()
  await item().click()
  server.onPress(() => server.set({ state: 'installing', requested: true }))
  await button('Update').click()
  server.go()
  await expect(env()).toHaveText('SERVER IS UPDATING')
  server.back('99.0.1', { state: 'current', last: { from: '99.0.0', to: '99.0.1', at: 1, result: 'updated' } })
  await expect(half('Server')).toContainText('Up to date.', { timeout: 40_000 })
  await expect(item()).toHaveCount(0)
  await expect(env()).toHaveText('SIMULATOR')
})

test('an older server has a command to copy, and a device that may only look no button', async () => {
  newest = '0.2.7'
  let server = await openWith('0.2.6', null)
  await choose()
  await expect(half('Server')).toContainText('0.2.6 → 0.2.7')
  await expect(half('Server').getByRole('link', { name: /custom config or data folder/ })).toHaveAttribute('href', 'https://github.com/wynn-dev/tasty-desk#one-time-upgrade-for-a-user-service')
  await expect(button('Copy')).toBeVisible()
  expect(server.asked).toEqual([])
  await a.close()
  await server.stop()
  await a.server.stop()

  server = await openWith('99.0.0', { state: 'available', latest: '99.0.1' }, 'read')
  await expect(item()).toBeVisible()
  await choose()
  await expect(half('Server')).toContainText('This device may only look.')
  await expect(button('Update')).toHaveCount(0)
  await expect(button('Check now')).toBeVisible()
  expect(server.asked).toContain('server.checkUpdate')
})

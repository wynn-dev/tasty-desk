import { expect, test, type Locator, type Page } from '@playwright/test'
import { SHORTCUTS } from '../src/shared/shortcuts'
import { confirmCancel, expectConnected, launch, panel, pickSymbol, showTab, type Launched, type TestHooks } from './app'

// Typing a symbol anywhere, closing and reopening, one panel filling the
// window, and the list of shortcuts.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const hooks = <T>(fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
/** What a menu shortcut does, by the name of its item: keys pressed in a test never reach the menu. */
const menu = async (label: string, front = a.page) =>
  (await a.app.browserWindow(front)).evaluate((window, label) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    const item = Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === label)
    if (item.enabled) item.click({}, window, window.webContents)
  }, label)
const tabs = (page: Page) => page.locator('.dv-tab').allTextContents()
const selected = (page: Page) => page.locator('.dv-active-group .dv-active-tab')
const box = (page: Page, kind: string) => panel(page, kind).locator('.symbol-input input').first()
const hits = (page: Page) => page.locator('.search-hits .hit')
const tab = (page: Page, title: string | RegExp) => page.locator('.dv-tab', { hasText: title }).first()
const size = async (page: Page, kind: string) => {
  const r = await page.locator('.dv-groupview').filter({ has: panel(page, kind) }).boundingBox()
  return r && [r.x, r.y, r.width, r.height].map(Math.round)
}
const quantity = (page: Page) => panel(page, 'ticket').locator('[data-quantity]')
/** What of the dock is around a panel. */
const around = (page: Page, kind: string) => page.locator('.dv-content-container').filter({ has: panel(page, kind) })
/** The chart shows this symbol, and is the panel that gets the keys. */
async function chartOf(symbol: string) {
  await expectConnected(a.page)
  await pickSymbol(panel(a.page, 'chart'), symbol)
  await expect(tab(a.page, symbol)).toBeVisible()
  await panel(a.page, 'chart').locator('.tdc-chart').click()
}

test('text that was not entered never stays in a symbol box', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  const input = box(page, 'chart')
  for (const leave of [
    () => input.press('Escape'),
    () => panel(page, 'chart').locator('.tdc-chart').click(),
    () => panel(page, 'watchlist').locator('canvas').first().click({ position: { x: 5, y: 5 } })
  ]) {
    await input.click()
    await input.fill('NV')
    await expect(hits(page).first()).toBeVisible()
    await leave()
    await expect(input).toHaveValue(await tab(page, 'SPY').count() ? 'SPY' : '')
    await expect(hits(page)).toHaveCount(0)
  }
  // a box that was emptied, by a click in it or from the panel
  for (const start of [() => input.click(), () => page.keyboard.type('n')]) {
    await start()
    await page.keyboard.press('Backspace')
    await expect(input).toHaveValue('')
    await panel(page, 'chart').locator('.tdc-chart').click()
    await expect(input).toHaveValue('SPY')
  }
  await pickSymbol(panel(page, 'ticket'), 'AAPL')
  await box(page, 'ticket').click()
  await page.keyboard.press('Backspace')
  await quantity(page).click()
  await expect(box(page, 'ticket')).toHaveValue('AAPL')
})

test('a letter typed at the selected panel goes into its symbol box; Enter takes it, Escape puts the old one back', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  const input = box(page, 'chart')
  await page.keyboard.type('nvd')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('NVD')
  await expect(hits(page).filter({ hasText: 'NVDA' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('SPY')
  await expect(input).not.toBeFocused()
  await page.keyboard.type('nvda')
  await expect(hits(page).first()).toContainText('NVDA')
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('NVDA')
  await expect(tab(page, 'NVDA')).toBeVisible()
  // and the next letter starts the next symbol
  await expect(input).not.toBeFocused()
  await page.keyboard.type('msft')
  await expect(input).toHaveValue('MSFT')
  await page.keyboard.press('Enter')
  await expect(tab(page, 'MSFT')).toBeVisible()
  // digits, spaces and keys with ⌘ or ⌥ are not a symbol
  for (const k of ['5', ' ', 'Alt+n', 'ControlOrMeta+u']) await page.keyboard.press(k)
  await expect(input).toHaveValue('MSFT')
})

test('typing goes nowhere from another box, a dialog, a menu or a review', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  const chart = box(page, 'chart')
  const ticket = panel(page, 'ticket')

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.keyboard.type('nv')
  await expect(chart).toHaveValue('SPY')
  await page.keyboard.press('Escape')

  await page.locator('.dv-groupview').filter({ has: panel(page, 'chart') }).getByRole('button', { name: 'Add panel' }).click()
  await expect(page.locator('.add-menu')).toBeVisible()
  await page.keyboard.type('nv')
  await expect(chart).toHaveValue('SPY')
  await page.keyboard.press('Escape')
  await expect(page.locator('.add-menu')).toHaveCount(0)

  // the ticket: a letter in its quantity is the quantity's, and none reaches a reviewed order
  await pickSymbol(ticket, 'AAPL')
  await quantity(page).fill('3')
  await page.keyboard.type('n')
  await expect(box(page, 'ticket')).toHaveValue('AAPL')
  await quantity(page).fill('3')
  await ticket.getByRole('button', { name: /^Review/ }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  await page.keyboard.type('nv')
  await expect(box(page, 'ticket')).toHaveValue('AAPL')
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  expect(await page.evaluate(async () => (await window.tasty.intents()).map((i) => i.outcome))).toEqual(['reviewed'])
})

test('the quantity shortcut takes the whole quantity of the ticket, also from another window', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  // a ticket without an order yet asks for its symbol
  await menu('Order Quantity')
  await expect(quantity(page).or(box(page, 'ticket')).and(page.locator(':focus'))).toBeVisible()
  await pickSymbol(panel(page, 'ticket'), 'AAPL')
  await quantity(page).fill('12')
  await panel(page, 'chart').locator('.tdc-chart').click()
  await menu('Order Quantity')
  await expect(quantity(page)).toBeFocused()
  await page.keyboard.type('7')
  await expect(quantity(page)).toHaveValue('7')

  const [other] = await Promise.all([a.app.waitForEvent('window'), menu('New Window')])
  await expectConnected(other)
  await quantity(page).blur()
  await menu('Order Quantity')
  await expect(quantity(page)).toBeFocused()
  expect(a.app.windows()).toHaveLength(2)
})

test('a panel shortcut goes to the panel, then to the next of its kind, and adds one only where there is none', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  const before = await tabs(page)
  await menu('Orders')
  await expect(selected(page)).toHaveText('Orders')
  await menu('Watchlist')
  await expect(selected(page)).toHaveText(/^Watchlist/)
  expect(await tabs(page)).toEqual(before)
  await menu('Option Chain')
  await expect(page.locator('.dv-tab')).toHaveCount(before.length + 1)
  await menu('Option Chain')
  await expect(page.locator('.dv-tab')).toHaveCount(before.length + 1)
})

test('a panel shortcut gives that panel the keys, also the first time and before its rows are there', async () => {
  a = await launch()
  const { page } = a
  await chartOf('AAPL')
  /** The keys go to the panel, and stay in it. */
  const inside = (kind: string, what: string) => expect(panel(page, kind).locator(what).and(page.locator(':focus'))).toBeVisible({ timeout: 15_000 })
  // each of these is new on this desk, and its rows or drawing come after it
  await menu('Option Chain')
  await inside('chain', '.grid-scroll')
  await menu('Time && Sales')
  await inside('timesales', '.grid-scroll')
  await menu('Vol Surface')
  await inside('surface', '.vs-canvas')
  await menu('Order Ticket')
  // but never the inside of a ticket, where ⌘↵ sends
  await expect(around(page, 'ticket')).toBeFocused()
  // from there a letter starts a symbol, as in any panel, and nothing was ordered
  await page.keyboard.type('msft')
  await expect(box(page, 'ticket')).toHaveValue('MSFT')
  await page.keyboard.press('Enter')
  await expect(selected(page)).toHaveText(/MSFT/)
  expect(await page.evaluate(() => window.tasty.intents())).toEqual([])
})

test('a panel shortcut gives the keys to a panel without rows too, and to its rows once they are there', async () => {
  a = await launch()
  const { page } = a
  await chartOf('AAPL')
  /** Which panel Tab goes on in: the one the shortcut went to, not the one before it. */
  const tabIn = async () => {
    await page.keyboard.press('Tab')
    return page.evaluate(() => document.activeElement!.closest('[data-panel]')?.getAttribute('data-panel'))
  }
  await menu('Time && Sales')
  const sales = panel(page, 'timesales')
  const size = sales.getByLabel('Min size')
  await size.fill('9999999')
  await expect(sales.getByText(/^No trade of/)).toBeVisible()
  await box(page, 'watchlist').click()
  await menu('Time && Sales')
  // the menu's message reaches the page after item.click() returns
  await expect(around(page, 'timesales')).toBeFocused()
  expect(await tabIn()).toBe('timesales')

  // a ticket in a link group that has no symbol
  await menu('Order Ticket')
  await panel(page, 'ticket').locator('.link-picker > button').click()
  await panel(page, 'ticket').locator('.link-menu .link-purple').click()
  await page.waitForTimeout(1000) // the layout is kept
  await page.reload()
  await expect(panel(page, 'ticket').getByText(/^Enter a symbol/)).toBeVisible()
  await box(page, 'watchlist').click()
  await menu('Order Ticket')
  await expect(around(page, 'ticket')).toBeFocused()
  expect(await tabIn()).toBe('ticket')

  // a chain whose strikes are not there yet
  await a.app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => any>
    const real = handlers.get('sym:chain')!
    ipcMain.removeHandler('sym:chain')
    ipcMain.handle('sym:chain', async (...args) => {
      await new Promise<void>((r) => ((globalThis as any).__chain = r))
      return real(...args)
    })
  })
  await box(page, 'watchlist').click()
  await menu('Option Chain')
  await expect.poll(() => a.app.evaluate(() => !!(globalThis as any).__chain)).toBe(true)
  await expect(panel(page, 'chain').locator('.grid-scroll')).toHaveCount(0)
  // the shortcut again, as someone does who sees nothing yet
  await menu('Option Chain')
  await a.app.evaluate(() => (globalThis as any).__chain())
  await expect(panel(page, 'chain').locator('.grid-scroll')).toBeFocused({ timeout: 15_000 })
})

test('a panel whose rows come late never takes the keys from where they went meanwhile', async () => {
  a = await launch()
  const { page } = a
  await chartOf('AAPL')
  // the chain waits for its strikes until the test lets them through
  await a.app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => any>
    const real = handlers.get('sym:chain')!
    ipcMain.removeHandler('sym:chain')
    ipcMain.handle('sym:chain', async (...args) => {
      await new Promise<void>((r) => ((globalThis as any).__chain = r))
      return real(...args)
    })
  })
  await menu('Option Chain')
  await expect.poll(() => a.app.evaluate(() => !!(globalThis as any).__chain)).toBe(true)
  await box(page, 'watchlist').click()
  await a.app.evaluate(() => (globalThis as any).__chain())
  await expect(panel(page, 'chain').locator('.grid-scroll')).toBeVisible({ timeout: 15_000 })
  await page.waitForTimeout(300)
  await expect(box(page, 'watchlist')).toBeFocused()
})

const MOD = process.platform === 'darwin' ? 'meta' : 'control'
const ENTER = { keyCode: 'Enter', modifiers: [MOD] }
/** A shortcut as the app gets it: the page has the key first, then the menu bar does what its item says. */
const cut = (keyCode: string, label: string) => [{ keyCode, modifiers: [MOD] }, label]
const SHOW = 'menu-will-show'
const CLOSE = 'menu-will-close'
/** An arrow that chose the item by keyboard and is not let go yet. */
const STILL_DOWN = { keyCode: 'Left', modifiers: ['isautorepeat'] }
/** An item chosen with the pointer, and keys right after: a Mac has the page take them until the menu is gone, or longer if it was found by the search in Help, and only then runs the item. */
const chosen = (label: string, ...keys: (typeof ENTER)[]) => [SHOW, ...keys, CLOSE, STILL_DOWN, ...keys, label, ...keys]
/** Keys, menu items by their names, the menu opening or closing, and pauses in ms, all queued in one go. No key gets to the menu bar by itself. */
const press = (...keys: (typeof ENTER | string | number)[]) => pressIn(a.page, ...keys)
const pressIn = async (page: Page, ...keys: (typeof ENTER | string | number)[]) =>
  (await a.app.browserWindow(page)).evaluate(async (window, keys) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    window.webContents.setIgnoreMenuShortcuts(true)
    for (const one of keys) {
      if (typeof one === 'number') await new Promise((done) => setTimeout(done, one))
      else if (one === 'menu-will-show' || one === 'menu-will-close') Menu.getApplicationMenu().emit(one)
      // macOS closes the window by itself: there the item's own click does nothing
      else if (one === 'Close Window') window.close()
      else if (typeof one === 'string') Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === one).click({}, window, window.webContents)
      // a button is pressed by the character Return makes, which only a real key brings by itself
      else if (!window.isDestroyed()) for (const type of one.modifiers.length ? ['keyDown', 'keyUp'] : ['keyDown', 'char', 'keyUp']) window.webContents.sendInputEvent({ type, ...one } as any)
    }
  }, keys)
/** Orders that went to the simulator, once whatever was on its way has had its time. */
async function sent(page = a.page) {
  await page.waitForTimeout(500)
  return page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.operation === 'place' && i.dispatch !== undefined).length)
}
/** The other windows are asked for a panel: that takes `ms`, and they have it or not. */
const others = (ms: number, have = false) =>
  a.app.evaluate(({ ipcMain }, [ms, have]) => {
    ipcMain.removeHandler('win:askOther')
    ipcMain.handle('win:askOther', () => new Promise((done) => setTimeout(done, ms as number, have)))
  }, [ms, have] as const)
/** One share of MSFT far below the market is reviewed, and ⌘↵ sends it without asking. */
async function reviewed() {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(() => window.tasty.updateLock({ orderAuth: 'unlock' }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await quantity(page).fill('1')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
  return ticket
}

for (const [key, label, kind] of [['3', 'Option Chain', 'chain'], ['8', 'Time && Sales', 'timesales'], ['9', 'Vol Surface', 'surface']]) {
  test(`⌘${key} for the first time and ⌘↵ at once never send the order in the ticket`, async () => {
    const ticket = await reviewed()
    const { page } = a
    const from = {
      '⌘4': async () => {
        await menu('Chart')
        await menu('Order Ticket')
        await expect(selected(page)).toHaveText(/^Ticket/)
      },
      'a click': async () => {
        await ticket.locator('.review-frozen').click()
        await expect(ticket.locator(':focus')).toBeVisible()
      }
    }
    const [pressed, item] = cut(key, label)
    const ways: [string, number, Parameters<typeof press>][] = [
      ['before and with the message of the menu', 0, [pressed, ENTER, item, ENTER, 35, ENTER]],
      ['while the other windows are asked', 300, [pressed, item, ENTER, 100, ENTER]],
      ['the same, chosen in the menu with the pointer', 300, [item, 100, ENTER]]
    ]
    for (const [way, late, keys] of ways)
      for (const [start, go] of Object.entries(from)) {
        await others(late)
        await go()
        await press(...keys)
        await expect(panel(page, kind)).toBeVisible()
        expect(await sent(), `from ${start}, ${way}`).toBe(0)
        await expect(panel(page, kind).locator(':focus')).toBeVisible()
        await menu('Close Tab')
        await expect(panel(page, kind)).toHaveCount(0)
      }
    // the order was there to be sent all along
    await from['a click']()
    await press(ENTER)
    await expect.poll(() => sent()).toBe(1)
  })
}

for (const [key, label] of [[',', 'Settings…'], ['/', 'Keyboard Shortcuts']]) {
  test(`⌘${key} and ⌘↵ at once never send the order in the ticket, nor does ⌘↵ once Settings is closed`, async () => {
    const ticket = await reviewed()
    const { page } = a
    const frozen = ticket.locator('.review-frozen')
    const settings = page.getByRole('dialog', { name: 'Settings' })
    // all but the seconds that are left
    const text = async () => (await frozen.innerText()).replace(/valid \d+s/, '')
    const terms = await text()
    const [pressed, item] = cut(key, label)
    const ways: [string, Parameters<typeof press>][] = [
      ['before and with the message of the menu', [pressed, ENTER, item, ENTER, 35, ENTER]],
      ['chosen in the menu with the pointer', [item, 100, ENTER]]
    ]
    for (const [way, keys] of ways)
      for (const from of [frozen, ticket.locator('.price-row input'), quantity(page)]) {
        await from.focus()
        await press(...keys)
        await expect(settings).toBeVisible()
        expect(await sent(), way).toBe(0)
        await page.keyboard.press('Escape')
        await expect(settings).toHaveCount(0)
        await expect(around(page, 'ticket')).toBeFocused()
        await press(ENTER)
        expect(await sent(), `${way}, closed again`).toBe(0)
        expect(await text()).toBe(terms)
      }
    // the order was there to be sent all along
    await frozen.focus()
    await press(ENTER)
    await expect.poll(() => sent()).toBe(1)
  })
}

const SPACE = { keyCode: 'Space', modifiers: [] as string[] }
const PLAIN = { keyCode: 'Enter', modifiers: [] as string[] }

for (const [label, count] of [['Settings…', 10], ['Option Chain', 10], ['Check for Updates…', 2], ['Keyboard Shortcuts', 2], ['Order Quantity', 2], ['Watchlist', 2]] as const) {
  test(`${label} chosen in the menu, and no key at that moment sends the order behind it; a deliberate one after it does`, async () => {
    test.setTimeout(180_000)
    const ticket = await reviewed()
    const { page } = a
    const settings = page.getByRole('dialog', { name: 'Settings' })
    const send = ticket.getByRole('button', { name: /^Send/ })
    const places: [string, Locator, (typeof ENTER)[]][] = [
      ['the summary', ticket.locator('.review-frozen'), [ENTER]],
      ['the price', ticket.locator('.price-row input'), [ENTER]],
      ['Send', send, [PLAIN, SPACE, ENTER]]
    ]
    for (const [name, from, keys] of places)
      for (let i = 0; i < count; i++) {
        await from.focus()
        await press(...chosen(label, ...keys))
        if (label === 'Order Quantity') await expect(quantity(page)).toBeFocused()
        else if (label === 'Watchlist') await expect(selected(page)).toHaveText(/^Watchlist/)
        else if (label === 'Option Chain') await expect(panel(page, 'chain').locator(':focus')).toBeVisible()
        else await expect(settings).toBeVisible()
        expect(await sent(), `from ${name}, try ${i + 1}`).toBe(0)
        if (await settings.count()) await page.keyboard.press('Escape')
        else if (label === 'Option Chain') await menu('Close Tab')
        await expect(settings).toHaveCount(0)
        await expect(send).toBeEnabled()
      }
    await ticket.locator('.price-row input').click()
    await press(ENTER)
    await expect.poll(() => sent()).toBe(1)
  })
}

test('no key sends while a new window opens or a closed tab comes back, nor in a popped-out ticket its menu leads away from', async () => {
  await reviewed()
  const { page } = a
  const frozen = panel(page, 'ticket').locator('.review-frozen')
  await (await a.app.browserWindow(page)).evaluate((w) => w.focus())
  await tab(page, /^Watchlist/).locator('.dv-default-tab-action').click()
  await expect(panel(page, 'watchlist')).toHaveCount(0)
  await frozen.focus()
  await press(...chosen('Reopen Last Closed', ENTER))
  await expect(panel(page, 'watchlist')).toBeVisible()
  expect(await sent()).toBe(0)

  await frozen.focus()
  const [other] = await Promise.all([a.app.waitForEvent('window'), press(...chosen('New Window', ENTER))])
  await expectConnected(other)
  expect(await sent()).toBe(0)
  await (await a.app.browserWindow(page)).evaluate((w) => w.focus())
  await frozen.click()
  await press(ENTER)
  await expect.poll(() => sent()).toBe(1)

  // the ticket alone in a window of its own: the chart asked for is in the first one
  const [own] = await Promise.all([
    a.app.waitForEvent('window'),
    page.locator('.dv-groupview').filter({ has: panel(page, 'ticket') }).getByRole('button', { name: 'Move to a new window' }).click()
  ])
  await expectConnected(own)
  const ticket = panel(own, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await quantity(own).fill('1')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
  for (const label of ['Chart', 'Settings…']) {
    await (await a.app.browserWindow(own)).evaluate((w) => w.focus())
    await ticket.locator('.review-frozen').focus()
    await pressIn(own, ...chosen(label, ENTER))
    expect(await sent(), label).toBe(1)
  }
  await expect(own.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await own.keyboard.press('Escape')
  await ticket.locator('.review-frozen').click()
  await pressIn(own, ENTER)
  await expect.poll(() => sent()).toBe(2)

  // closing takes a moment, in which the page still gets keys: here the window stays
  await ticket.getByRole('button', { name: 'New order' }).click()
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
  await own.evaluate(() => void (window.close = () => {}))
  await (await a.app.browserWindow(own)).evaluate((w) => void w.once('close', (e: any) => e.preventDefault()))
  for (const label of ['Close Tab', 'Close Window']) {
    await ticket.locator('.review-frozen').focus()
    await pressIn(own, ...chosen(label, ENTER), 100, ENTER)
    expect(await sent(), label).toBe(2)
  }
})

for (const [name, ...keys] of [
  ['Close Tab in the menu', ...chosen('Close Tab', ENTER)],
  ['Close Window in the menu', ...chosen('Close Window', ENTER)],
  ['⌘W', { keyCode: 'w', modifiers: ['meta'] }, ENTER, 'Close Tab', ENTER],
  ['⌘N', { keyCode: 'n', modifiers: ['meta'] }, ENTER, 'New Window', ENTER],
  ['⇧⌘T', { keyCode: 'T', modifiers: ['meta', 'shift'] }, ENTER, 'Reopen Last Closed', ENTER]
] as [string, ...Parameters<typeof press>][]) {
  test(`${name} and ⌘↵ at once never send the order in the ticket`, async () => {
    await reviewed()
    const { page } = a
    const [other] = await Promise.all([a.app.waitForEvent('window'), page.evaluate(() => window.tasty.newWindow())])
    await expectConnected(other)
    await tab(page, /^Watchlist/).locator('.dv-default-tab-action').click()
    await (await a.app.browserWindow(page)).evaluate((w) => w.focus())
    await panel(page, 'ticket').locator('.review-frozen').click()
    await press(...keys)
    expect(await sent(other)).toBe(0)
  })
}

test('the keys come back after a menu command that is ignored, and with the next click or typing after a menu or an Edit item', async () => {
  const ticket = await reviewed()
  const { page } = a
  const price = ticket.locator('.price-row input')
  // a dialog waits for its answer: Return is for that
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Close' }).focus()
  await press('Option Chain', 'Settings…', 'Order Quantity', 'Close Tab')
  await page.waitForTimeout(300)
  await press(PLAIN)
  await expect(settings).toHaveCount(0)
  await expect(panel(page, 'chain')).toHaveCount(0)
  expect(await sent()).toBe(0)

  // the page goes away with the command, and the next one is asked before it has its desk
  await press('Settings…')
  await page.reload({ waitUntil: 'commit' })
  await press('Settings…', 'Option Chain')
  await expectConnected(page)
  if (await settings.count()) await page.keyboard.press('Escape')
  await pickSymbol(ticket, 'MSFT')
  await quantity(page).fill('1')
  await price.fill('2')
  await price.fill('1')
  // Undo in the field, and Return at once reviews what it left there
  await press('Undo', PLAIN)
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
  await price.click()
  // a menu opened and closed again, or an Edit item: the keys are back with the next click or typing
  await press(SHOW, ENTER, CLOSE, ENTER, SHOW, CLOSE, 'Copy', ENTER)
  expect(await sent()).toBe(0)
  await price.click()
  await press(ENTER)
  await expect.poll(() => sent()).toBe(1)

  await ticket.getByRole('button', { name: 'New order' }).click()
  await price.fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
  await price.focus()
  await press(SHOW, { keyCode: 'Left', modifiers: [] }, ENTER, CLOSE)
  expect(await sent()).toBe(1)
  await press({ keyCode: 'Left', modifiers: [] }, ENTER)
  await expect.poll(() => sent()).toBe(2)
})

test('a shortcut and Return at once never press Send in the ticket or Send change in Orders; Return by itself does', async () => {
  const ticket = await reviewed()
  const { page } = a
  const send = ticket.getByRole('button', { name: /^Send/ })
  await send.focus()
  const [quick, item] = cut('j', 'Order Quantity')
  await press(quick!, PLAIN, item!)
  await expect(quantity(page)).toBeFocused()
  expect(await sent()).toBe(0)
  await send.focus()
  await press(PLAIN)
  await expect.poll(() => sent()).toBe(1)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('1.5')
  await orders.getByLabel('New limit price').press('Enter')
  const change = orders.getByRole('button', { name: 'Send change' })
  const changes = async () => (await sent(), page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.operation === 'replace' && i.dispatch !== undefined).length))
  for (const [key, label] of [[',', 'Settings…'], ['/', 'Keyboard Shortcuts'], ['2', 'Chart'], ['4', 'Order Ticket'], ['j', 'Order Quantity']] as const)
    for (const act of [PLAIN, SPACE]) {
      await change.focus()
      const [pressed, item] = cut(key, label)
      await press(pressed!, act, item!, act)
      expect(await changes(), `${label}, ${act.keyCode}`).toBe(0)
      await page.keyboard.press('Escape')
      await expect(change).toBeEnabled()
    }
  await change.focus()
  await press(PLAIN)
  await expect.poll(changes).toBe(1)
})

test('a shortcut and Return at once never press the last button of the question before a cancel; Return by itself does', async () => {
  const ticket = await reviewed()
  const { page } = a
  await ticket.locator('.review-frozen').click()
  await press(ENTER)
  await expect.poll(() => sent()).toBe(1)
  await showTab(page, 'Orders')
  await panel(page, 'orders').locator('tbody tr').getByRole('button', { name: 'Cancel', exact: true }).click()
  const cancel = await confirmCancel(page)
  const cancels = async () => (await sent(), page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.operation === 'cancel' && i.dispatch !== undefined).length))
  for (const [key, label] of [[',', 'Settings…'], ['n', 'New Window']] as const)
    for (const act of [PLAIN, SPACE]) {
      await (await a.app.browserWindow(page)).evaluate((w) => w.focus())
      await cancel.focus()
      const pressed = { keyCode: key, modifiers: ['meta'] }
      const opens = key === 'n' ? a.app.waitForEvent('window') : undefined
      await press(pressed, act, label, act)
      await opens
      expect(await cancels(), `${label}, ${act.keyCode}`).toBe(0)
      await expect(cancel).toBeEnabled()
    }
  await (await a.app.browserWindow(page)).evaluate((w) => w.focus())
  await cancel.focus()
  await press(PLAIN)
  await expect.poll(cancels).toBe(1)
})

test('Lock Tasty Desk chosen in the menu sends nothing, and Space or Return alone unlocks right after it', async () => {
  const ticket = await reviewed()
  const { page } = a
  const send = ticket.getByRole('button', { name: /^Send/ })
  const prompts = () => hooks((t) => t.prompts.length)
  for (const key of [SPACE, PLAIN]) {
    await send.focus()
    const before = await prompts()
    await press(...chosen('Lock Tasty Desk', ENTER))
    await expect(page.locator('.lock-unlock')).toBeFocused()
    expect(await prompts()).toBe(before)
    await press(key)
    await expect(page.locator('.lock-screen')).toHaveCount(0)
    expect(await prompts()).toBe(before + 1)
    expect(await sent()).toBe(0)
  }
  // before the page shows that it is locked, too
  await send.focus()
  await press(...chosen('Lock Tasty Desk', PLAIN, SPACE))
  expect(await sent()).toBe(0)
  if (await page.locator('.lock-screen').count()) await press(SPACE)
  await expect(page.locator('.lock-screen')).toHaveCount(0)
  await ticket.locator('.price-row input').click()
  await expect(send).toBeEnabled()
  await press(ENTER)
  await expect.poll(() => sent()).toBe(1)
})

test('⌘4 and ⌘↵ send nothing; with Tab into the ticket between them the order goes out once', async () => {
  const ticket = await reviewed()
  const { page } = a
  await menu('Chart')
  // the menu's message can take longer than the next key, and in the ticket ⌘4 changes nothing
  await expect(panel(page, 'chart').locator(':focus')).toBeVisible()
  await press(...cut('4', 'Order Ticket'), ENTER, 35, ENTER)
  expect(await sent()).toBe(0)
  await expect(around(page, 'ticket')).toBeFocused()
  // another window has the panel asked for: here the keyboard stays around the ticket
  await ticket.locator('.review-frozen').click()
  await others(0, true)
  await press(...cut('3', 'Option Chain'), ENTER)
  expect(await sent()).toBe(0)
  await expect(around(page, 'ticket')).toBeFocused()

  for (let i = 0; i < 12 && !(await quantity(page).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(quantity(page)).toBeFocused()
  // ⌘4 in the ticket leaves the keyboard where it is
  await press(...cut('4', 'Order Ticket'))
  await page.waitForTimeout(200)
  await expect(quantity(page)).toBeFocused()
  await press(ENTER)
  await expect.poll(() => sent()).toBe(1)
})

test('a new chart is a copy of the one beside it', async () => {
  a = await launch()
  const { page } = a
  await chartOf('NVDA')
  const chart = page.locator('.dv-groupview').filter({ has: panel(page, 'chart') })
  await panel(page, 'chart').getByRole('button', { name: '1H', exact: true }).click()
  await chart.getByRole('button', { name: 'Add panel' }).click()
  await page.locator('.add-menu').getByText('Chart', { exact: true }).click()
  await expect(chart.locator('.dv-tab')).toHaveCount(2)
  await expect(box(page, 'chart')).toHaveValue('NVDA')
  await expect(panel(page, 'chart').getByRole('button', { name: '1H', exact: true })).toHaveClass(/\bon\b/)
  // a copy, not the same one
  await panel(page, 'chart').getByRole('button', { name: 'D', exact: true }).click()
  await chart.locator('.dv-tab').first().click()
  await expect(panel(page, 'chart').getByRole('button', { name: '1H', exact: true })).toHaveClass(/\bon\b/)
})

test('Close Tab closes one tab, Reopen brings each back where it was with its settings', async () => {
  a = await launch()
  const { page } = a
  await chartOf('NVDA')
  const before = await tabs(page)
  for (const kind of ['chart', 'watchlist'] as const) {
    const was = (await size(page, kind))!
    await menu(kind === 'chart' ? 'Chart' : 'Watchlist')
    await menu('Close Tab')
    await expect(panel(page, kind)).toHaveCount(0)
    await menu('Reopen Last Closed')
    await expect(panel(page, kind)).toBeVisible()
    await expect.poll(async () => Math.max(...(await size(page, kind))!.map((n, i) => Math.abs(n - was[i])))).toBeLessThanOrEqual(2)
  }
  await menu('Chart')
  await menu('Close Tab')
  await expect(page.locator('.dv-tab')).toHaveCount(before.length - 1)
  await expect(panel(page, 'chart')).toHaveCount(0)
  await menu('Watchlist')
  await menu('Close Tab')
  await menu('Orders')
  await menu('Close Tab')
  await expect(page.locator('.dv-tab')).toHaveCount(before.length - 3)
  for (let i = 1; i <= 3; i++) {
    await menu('Reopen Last Closed')
    await expect(page.locator('.dv-tab')).toHaveCount(before.length - 3 + i)
  }
  expect(await tabs(page)).toEqual(before)
  await expect(box(page, 'chart')).toHaveValue('NVDA')
  await menu('Reopen Last Closed')
  await page.waitForTimeout(300)
  expect(await tabs(page)).toEqual(before)
})

test('tabs of one group, all closed, come back as one group in its place, also after a restart and with the panel beside it', async () => {
  a = await launch()
  await chartOf('SPY')
  const groups = () =>
    a.page.locator('.dv-groupview').evaluateAll((all) =>
      all.map((g) => ({ tabs: [...g.querySelectorAll('.dv-tab')].map((t) => t.textContent), at: (({ x, y, width, height }) => [x, y, width, height].map(Math.round))(g.getBoundingClientRect()) })).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1])
    )
  const count = async (n: number) => expect(a.page.locator('.dv-tab')).toHaveCount(n)
  const before = await groups()
  const all = before.flatMap((g) => g.tabs).length
  const close = async (...labels: string[]) => {
    for (const label of labels) {
      const n = await a.page.locator('.dv-tab').count()
      await menu(label)
      await menu('Close Tab')
      await count(n - 1)
    }
  }
  const reopen = async (times: number) => {
    for (let i = 0; i < times; i++) {
      const n = await a.page.locator('.dv-tab').count()
      await menu('Reopen Last Closed')
      await count(n + 1)
    }
  }
  const near = (was: typeof before, now: typeof before) => {
    expect(now.map((g) => g.tabs)).toEqual(was.map((g) => g.tabs))
    now.forEach((g, i) => g.at.forEach((n, j) => expect(Math.abs(n - was[i].at[j]), JSON.stringify(now)).toBeLessThanOrEqual(2)))
  }
  await close('Positions', 'Orders', 'Account')
  await reopen(3)
  near(before, await groups())

  await close('Positions', 'Orders', 'Account')
  await reopen(1)
  await a.page.waitForTimeout(600)
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expectConnected(a.page)
  await reopen(2)
  near(before, await groups())

  await close('Chart', 'Positions', 'Orders', 'Account')
  await reopen(4)
  await count(all)
  expect((await groups()).map((g) => g.tabs)).toEqual(before.map((g) => g.tabs))
  await server.stop()
})

test('the last tab of the only window, closed by its ×, comes back however soon', async () => {
  a = await launch()
  const { page } = a
  await chartOf('NVDA')
  const left = await page.locator('.dv-tab').count()
  for (let i = left; i > 1; i--) {
    await page.locator('.dv-tab').filter({ hasNotText: /NVDA · \d/ }).first().click()
    await menu('Close Tab')
    await expect(page.locator('.dv-tab')).toHaveCount(i - 1)
  }
  await page.waitForTimeout(600)
  await page.locator('.dv-tab .dv-default-tab-action').click()
  await menu('Reopen Last Closed')
  await expect(page.locator('.dv-tab')).toHaveCount(1)
  await expect(box(page, 'chart')).toHaveValue('NVDA')
})

test('Close Tab on the last tab closes a window; Reopen brings that back too, also after a restart', async () => {
  a = await launch()
  await chartOf('NVDA')
  const group = a.page.locator('.dv-groupview').filter({ has: panel(a.page, 'chart') })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(box(pop, 'chart')).toHaveValue('NVDA')
  await expect(a.page.locator('[data-panel="chart"]')).toHaveCount(0)
  const closed = pop.waitForEvent('close')
  await menu('Close Tab', pop)
  await closed
  expect(await a.page.locator('.dv-tab').count()).toBeGreaterThan(0)

  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expectConnected(a.page)
  expect(a.app.windows()).toHaveLength(1)
  const [again] = await Promise.all([a.app.waitForEvent('window'), menu('Reopen Last Closed')])
  await expect(box(again, 'chart')).toHaveValue('NVDA')
  await expect(again.getByRole('button', { name: 'Move back' })).toBeVisible()
  await Promise.all([again.waitForEvent('close'), again.getByRole('button', { name: 'Move back' }).click()])
  await expect(box(a.page, 'chart')).toHaveValue('NVDA')
  await server.stop()
})

test('a popped-out panel moves back to its place with its settings, and nothing is left to reopen', async () => {
  a = await launch()
  const { page } = a
  await chartOf('NVDA')
  const before = await size(page, 'chart')
  const names = await tabs(page)
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'chart') })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await pickSymbol(panel(pop, 'chart'), 'MSFT')
  await expect(tab(pop, 'MSFT')).toBeVisible()
  await Promise.all([pop.waitForEvent('close'), pop.getByRole('button', { name: 'Move back' }).click()])
  await expect(box(page, 'chart')).toHaveValue('MSFT')
  const now = (await size(page, 'chart'))!
  for (const i of [0, 1, 2, 3]) expect(Math.abs(now[i] - before![i]), `${now} was ${before}`).toBeLessThanOrEqual(2)
  expect(await tabs(page)).toHaveLength(names.length)
  await menu('Reopen Last Closed')
  await page.waitForTimeout(500)
  expect(a.app.windows()).toHaveLength(1)
  expect(await tabs(page)).toHaveLength(names.length)
})

test('a double click on a tab or ⌥↩ fills the window with that panel, and the same again puts all back', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  const all = () => Promise.all(['watchlist', 'chart', 'ticket', 'positions'].map((k) => size(page, k)))
  const before = await all()
  const fills = async () => {
    await expect.poll(async () => (await size(page, 'watchlist'))?.[2] ?? 0).toBeLessThan(2)
    expect((await size(page, 'chart'))![2]).toBeGreaterThan(before[0]![2] + before[1]![2])
    await expect(page.locator('.statusbar')).toBeVisible()
  }
  await tab(page, 'SPY').dblclick()
  await fills()
  await tab(page, 'SPY').dblclick()
  await expect.poll(all).toEqual(before)
  await panel(page, 'chart').locator('.tdc-chart').click()
  await page.keyboard.press('Alt+Enter')
  await fills()
  await page.keyboard.press('Alt+Enter')
  await expect.poll(all).toEqual(before)
  await page.keyboard.press('Alt+Enter')
  await page.getByRole('button', { name: 'Put the other panels back' }).click()
  await expect.poll(all).toEqual(before)
  // going to another panel puts all back too
  await page.keyboard.press('Alt+Enter')
  await menu('Orders')
  await expect(selected(page)).toHaveText('Orders')
  await expect(panel(page, 'watchlist').locator('canvas').first()).toBeInViewport()
  // in the ticket's quantity it is no Enter: nothing is reviewed
  await pickSymbol(panel(page, 'ticket'), 'AAPL')
  await quantity(page).fill('3')
  await page.keyboard.press('Alt+Enter')
  await expect.poll(async () => (await size(page, 'chart'))?.[2] ?? 0).toBeLessThan(2)
  await expect(panel(page, 'ticket').getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await expect(panel(page, 'ticket').getByRole('button', { name: /^Review/ })).toBeVisible()
})

test('a window filled by one panel opens like that again, and puts all back', async () => {
  a = await launch()
  await chartOf('SPY')
  const before = await size(a.page, 'ticket')
  await a.page.keyboard.press('Alt+Enter')
  await a.page.waitForTimeout(600)
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expectConnected(a.page)
  await expect.poll(async () => (await size(a.page, 'watchlist'))?.[2] ?? 0).toBeLessThan(2)
  await a.page.keyboard.press('Alt+Enter')
  await expect.poll(() => size(a.page, 'ticket')).toEqual(before)
  await server.stop()
})

test('an order staged from a panel that fills the window puts all back, so the ticket is seen', async () => {
  a = await launch()
  const { page } = a
  await chartOf('SPY')
  await page.keyboard.press('Alt+Enter')
  await expect(panel(page, 'ticket').locator('.symbol-input')).toBeHidden()
  await page.evaluate(() =>
    window.tasty.stage({ color: 'red', legs: [{ instrument: { symbol: 'SPY', streamerSymbol: 'SPY', instrumentType: 'Equity' }, side: 'buy', ratio: 1 }] } as any)
  )
  await expect(quantity(page)).toBeVisible()
  await expect(panel(page, 'watchlist').locator('canvas').first()).toBeInViewport()
  await expect(box(page, 'ticket')).toHaveValue('SPY')
})

test('closing the ticket while its order is on its way keeps the outcome in sight; reopened it is empty', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await hooks((t) => void (t.auth = 'wait'))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await quantity(page).fill('3')
  await ticket.getByRole('button', { name: /^Review/ }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
  await menu('Order Ticket')
  await menu('Close Tab')
  await expect(ticket).toHaveCount(0)
  await hooks((t) => t.settle!(true))
  await expect(page.locator('.order-results')).toContainText('AAPL')
  expect((await page.evaluate(() => window.tasty.intents())).map((i) => i.outcome)).toEqual(['accepted'])
  await menu('Reopen Last Closed')
  await expect(ticket).toBeVisible()
  await expect(ticket.getByRole('button', { name: /^(Send|Sending)/ })).toHaveCount(0)
  expect((await page.evaluate(() => window.tasty.intents())).length).toBe(1)
})

test('closing a popped-out ticket while its order is on its way keeps the outcome in sight on the desk', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'ticket') })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await expectConnected(pop)
  const ticket = panel(pop, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await quantity(pop).fill('3')
  await ticket.getByRole('button', { name: /^Review/ }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  // a letter at a review goes nowhere
  await pop.keyboard.type('nv')
  await expect(box(pop, 'ticket')).toHaveValue('AAPL')
  await hooks((t) => void (t.auth = 'wait'))
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
  await Promise.all([pop.waitForEvent('close'), menu('Close Tab', pop)])
  await hooks((t) => t.settle!(true))
  await expect(page.locator('.order-results')).toContainText('AAPL')
  // back again it holds no order
  const [again] = await Promise.all([a.app.waitForEvent('window'), menu('Reopen Last Closed')])
  await expect(panel(again, 'ticket')).toBeVisible()
  await expect(panel(again, 'ticket').getByRole('button', { name: /^(Send|Sending)/ })).toHaveCount(0)
  expect((await page.evaluate(() => window.tasty.intents())).map((i) => i.outcome)).toEqual(['accepted'])
})

test('the + menu works by keyboard', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const count = await page.locator('.dv-tab').count()
  const plus = page.locator('.dv-groupview').filter({ has: panel(page, 'watchlist') }).getByRole('button', { name: 'Add panel' })
  const lit = page.locator('.add-menu [role="menuitem"]:focus')
  await plus.focus()
  await page.keyboard.press('Enter')
  await expect(lit).toHaveText('Watchlist')
  await page.keyboard.press('ArrowUp')
  await expect(lit).toHaveText('Vol Surface')
  await page.keyboard.press('Escape')
  await expect(page.locator('.add-menu')).toHaveCount(0)
  await expect(plus).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowUp')
  await expect(lit).toHaveText('Time & Sales')
  await page.keyboard.press('Enter')
  await expect(page.locator('.dv-tab')).toHaveCount(count + 1)
  await expect(selected(page)).toHaveText(/^T&S/)
})

test('Keyboard Shortcuts lists every shortcut of the menu, once each', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await menu('Keyboard Shortcuts')
  const dialog = page.getByRole('tabpanel', { name: 'Shortcuts' })
  await expect(dialog).toBeVisible()
  const listed = await dialog.locator('dd').allTextContents()
  expect(listed).toEqual(SHORTCUTS.flatMap((g) => g.rows.map(([keys]) => keys)))
  const own = await a.app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).flatMap((i) => (i.accelerator && !i.role ? [i.accelerator] : []))
  )
  expect(own.length).toBeGreaterThan(14)
  for (const accelerator of own) {
    const keys = accelerator.replace('Shift+', '⇧').replace('CmdOrCtrl+', '⌘')
    expect(listed.filter((k) => k === keys), keys).toHaveLength(1)
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

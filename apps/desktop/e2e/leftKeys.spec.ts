import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// A shortcut takes the keyboard out of a ticket with a reviewed order. No key pressed after it may still reach that
// ticket: not one that comes to the page before the menu's message, nor one while another window or the page is slow.
// "Once per unlock" is on, so a ⌘↵ that got there would send without asking anything.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const MOD = process.platform === 'darwin' ? 'meta' : 'control'
const ENTER = { keyCode: 'Enter', modifiers: [MOD] }
/** the panels that are not on a new desk, by the names of their menu items: ⌘3, ⌘8 and ⌘9 */
const NEW = ['Option Chain', 'Time && Sales', 'Vol Surface']

/** One moment in the main process: menu items chosen (none: undefined), then keys, each so many ms later. */
const at = async (item: string | string[] | undefined, keys: { keyCode: string; modifiers: string[]; after?: number }[] = [], page = a.page) =>
  (await a.app.browserWindow(page)).evaluate(
    async (window, { item, keys }) => {
      const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
      for (const label of [item ?? []].flat()) Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === label).click({}, window, window.webContents)
      for (const { after, ...key } of keys) {
        if (after) await new Promise((done) => setTimeout(done, after))
        for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, ...key } as any)
      }
    },
    { item, keys }
  )
const held = () => a.app.evaluate(() => (globalThis as any).__tastyTest.keysHeld?.() ?? false)
const settled = () => expect.poll(held).toBe(false)

/** Orders that went to the simulator, once whatever was on its way has had its time. */
async function sent() {
  await a.page.waitForTimeout(700)
  return a.page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.operation === 'place' && i.dispatch !== undefined).length)
}

const body = (page: Page) => panel(page, 'ticket').locator('.ticket-body')
/** The ticket has the keys, and its order is reviewed and not sent. */
async function inTicket() {
  await at('Order Ticket')
  await settled()
  await expect.poll(() => body(a.page).evaluate((el) => el.contains(document.activeElement))).toBe(true)
  await expect(panel(a.page, 'ticket').getByRole('button', { name: /^Send/ })).toBeEnabled()
}

/** The other windows are asked for a panel, and that takes 80 ms. */
const slowToAnswer = () =>
  a.app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => any>
    const real = handlers.get('win:askOther')!
    ipcMain.removeHandler('win:askOther')
    ipcMain.handle('win:askOther', async (...args) => {
      await new Promise((done) => setTimeout(done, 80))
      return real(...args)
    })
  })

/** From now on the window in front is this one, or the last one the app or a test has shown, whatever other apps are on this screen. */
const inFront = async (page: Page) =>
  (await a.app.browserWindow(page)).evaluate((w) => {
    const { BrowserWindow } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    let front = w
    BrowserWindow.getFocusedWindow = () => front
    for (const one of BrowserWindow.getAllWindows()) {
      const show = one.show
      one.show = () => {
        front = one
        show.call(one)
      }
    }
  })
const enterInFront = () =>
  a.app.evaluate(({ BrowserWindow }, key) => BrowserWindow.getFocusedWindow()!.webContents.sendInputEvent({ type: 'keyDown', ...key } as any), ENTER)

/** One share of MSFT far below the market, reviewed. */
async function reviewed() {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(() => window.tasty.updateLock({ orderAuth: 'unlock' }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.getByLabel('Quantity').fill('1')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await inTicket()
}

test('a shortcut and ⌘↵ at the same moment never send the order in the ticket that was left', async () => {
  await reviewed()
  for (const item of [...NEW, 'Chart', 'Orders', 'New Window', 'Keyboard Shortcuts']) {
    await at(item, [ENTER, ENTER])
    expect(await sent(), item).toBe(0)
    await settled()
    if (item === 'Keyboard Shortcuts') await a.page.keyboard.press('Escape')
    if (item === 'New Window') await (await a.app.browserWindow(a.page)).evaluate((w) => w.focus())
    await inTicket()
  }
  // a tab that comes back takes the keys too
  await at('Vol Surface')
  await settled()
  await at('Close Tab')
  await expect(panel(a.page, 'surface')).toHaveCount(0)
  await inTicket()
  await at('Reopen Last Closed', [ENTER])
  await expect(panel(a.page, 'surface')).toBeVisible()
  await at(undefined, [ENTER])
  expect(await sent(), 'Reopen Last Closed').toBe(0)

  // the system can say that no window is in front, while this one still gets the keys
  await inTicket()
  await a.app.evaluate(({ BrowserWindow }) => {
    const real = BrowserWindow.getFocusedWindow
    BrowserWindow.getFocusedWindow = () => null
    setTimeout(() => (BrowserWindow.getFocusedWindow = real), 500)
  })
  await at('New Window', [ENTER])
  expect(await sent(), 'New Window with none in front').toBe(0)
  await settled()
  await (await a.app.browserWindow(a.page)).evaluate((w) => w.focus())

  // the order was there to be sent all along: gone back to, it goes out once
  await inTicket()
  await at(undefined, [ENTER])
  expect(await sent()).toBe(1)
})

test('the keys themselves, pressed without a pause, never send it either', async () => {
  await reviewed()
  for (const keyCode of ['3', '8', '9', '1']) {
    await at(undefined, [{ keyCode, modifiers: [MOD] }, ENTER, { ...ENTER, after: 5 }])
    expect(await sent(), keyCode).toBe(0)
    await inTicket()
  }
})

test('⌘↵ while the other windows are still being asked for the panel sends nothing', async () => {
  await reviewed()
  await slowToAnswer()
  // letters neither: they would start another symbol in the ticket, once it is no longer under review
  const keys = [{ ...ENTER, after: 35 }, { keyCode: 'n', modifiers: [] }, { ...ENTER, after: 10 }]
  // no other window has it, and it opens here
  for (const item of NEW) {
    await at(item, keys)
    expect(await sent(), item).toBe(0)
    await inTicket()
  }
  // another window has it
  for (const kind of ['chain', 'timesales', 'surface']) {
    const group = a.page.locator('.dv-groupview').filter({ has: panel(a.page, kind) })
    await at(NEW[['chain', 'timesales', 'surface'].indexOf(kind)])
    await settled()
    const [other] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
    await expect(panel(other, kind)).toBeVisible()
    await expect(panel(a.page, kind)).toHaveCount(0)
    await other.waitForTimeout(500) // its layout is kept
  }
  for (const item of NEW) {
    await (await a.app.browserWindow(a.page)).evaluate((w) => w.focus())
    await inTicket()
    await at(item, keys)
    expect(await sent(), `${item} in another window`).toBe(0)
  }
  await expect(panel(a.page, 'ticket').locator('.symbol-input input')).toHaveValue('MSFT')
})

test('a panel that opens for the first time does not take the keys back from the ticket gone to after it', async () => {
  await reviewed()
  for (const item of NEW) {
    await at([item, 'Order Ticket'])
    await settled()
    await a.page.waitForTimeout(300)
    await expect.poll(() => body(a.page).evaluate((el) => el.contains(document.activeElement)), item).toBe(true)
  }
  await at(undefined, [ENTER])
  expect(await sent()).toBe(1)
})

test('a window with the ticket does not come up for ⌘4 once ⌘3 was pressed after it', async () => {
  await reviewed()
  const { page } = a
  // the chain in a window of its own, without a ticket
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'chain') })
  await at('Option Chain')
  await settled()
  const [other] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(panel(other, 'chain')).toBeVisible()
  await other.waitForTimeout(500) // its layout is kept
  await inTicket()
  await inFront(other)
  await slowToAnswer()
  await at('Order Ticket', [], other)
  await other.waitForTimeout(20)
  await at('Option Chain', [], other)
  await other.waitForTimeout(150)
  await enterInFront()
  expect(await sent()).toBe(0)
  await expect(panel(other, 'chain')).toBeVisible()

  // ⌘4 alone still brings it up
  await at('Order Ticket', [], other)
  await other.waitForTimeout(150)
  await settled()
  await enterInFront()
  expect(await sent()).toBe(1)
})

test('⌘4 in a window that was left does not bring the ticket back once the user has gone to the other one', async () => {
  await reviewed()
  const { page } = a
  await at('Option Chain')
  await expect(panel(page, 'chain')).toBeVisible()
  const [other] = await Promise.all([a.app.waitForEvent('window'), at('New Window')])
  await expect(panel(other, 'watchlist')).toBeVisible()
  await settled()
  await inFront(page)
  await inTicket()
  await inFront(other)
  await slowToAnswer()
  await at('Order Ticket', [], other)
  await other.waitForTimeout(20)
  await (await a.app.browserWindow(page)).evaluate((w) => w.show())
  await at('Option Chain')
  await page.waitForTimeout(150)
  await enterInFront()
  expect(await sent()).toBe(0)

  // no shortcut in the other one, only a click on that window or ⌘`: the chain has the keys there
  await at('Option Chain')
  await settled()
  await (await a.app.browserWindow(other)).evaluate((w) => w.show())
  await at('Order Ticket', [], other)
  await other.waitForTimeout(20)
  await (await a.app.browserWindow(page)).evaluate((w) => w.show())
  await page.waitForTimeout(150)
  await enterInFront()
  expect(await sent(), 'no shortcut').toBe(0)
  await expect.poll(() => panel(page, 'chain').evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // A busy page gives its key to the menu late. On a Mac that acts on the window in front by then; here the item is chosen.
  await inTicket()
  await inFront(other)
  await (await a.app.browserWindow(other)).evaluate((w) => void w.webContents.executeJavaScript('for (const end = Date.now() + 1000; Date.now() < end; );'))
  await page.waitForTimeout(50)
  await at(undefined, [{ keyCode: '4', modifiers: [MOD] }], other)
  await (await a.app.browserWindow(page)).evaluate((w) => w.show())
  await at(undefined, [{ keyCode: '3', modifiers: [MOD] }])
  await page.waitForTimeout(100)
  await at('Order Ticket')
  await page.waitForTimeout(100)
  await enterInFront()
  expect(await sent(), 'busy').toBe(0)

  // pressed here it is for this window
  await settled()
  await at(undefined, [{ keyCode: '4', modifiers: [MOD] }])
  await at('Order Ticket')
  await settled()
  await enterInFront()
  expect(await sent()).toBe(1)
})

test('shortcuts of a window that was left, late from the menu, neither take nor undo a newer one', async () => {
  await reviewed()
  const { page } = a
  await at('Option Chain')
  await expect(panel(page, 'chain')).toBeVisible()
  const [other] = await Promise.all([a.app.waitForEvent('window'), at('New Window')])
  await expect(panel(other, 'watchlist')).toBeVisible()
  await settled()
  // the menu gets no key by itself here: the test says when, and in which order
  for (const one of [page, other]) await one.evaluate(() => window.addEventListener('keydown', (e) => /\d/.test(e.key) && e.preventDefault(), true))
  const busy = async (one: Page, ms: number) =>
    (await a.app.browserWindow(one)).evaluate((w, ms) => void w.webContents.executeJavaScript(`for (const end = Date.now() + ${ms}; Date.now() < end; );`), ms)
  const key = (keyCode: string) => ({ keyCode, modifiers: [MOD] })
  const [TICKET, CHAIN] = ['Order Ticket', 'Option Chain']
  for (const [there, here, menu] of [
    // its ⌘3 is still waiting while ⌘4 and ⌘3 are pressed here, and comes last or first
    ['3', '43', [TICKET, CHAIN, CHAIN]],
    ['3', '43', [CHAIN, TICKET, CHAIN]],
    // its ⌘4 comes after the ⌘3 pressed here
    ['43', '3', [CHAIN, TICKET, CHAIN]],
    ['43', '3', [TICKET, CHAIN, CHAIN]]
  ] as const) {
    const what = `${there} there, ${here} here, ${menu}`
    await (await a.app.browserWindow(page)).evaluate((w) => w.show())
    await inFront(page)
    await inTicket()
    await inFront(other)
    await (await a.app.browserWindow(other)).evaluate((w) => w.show())
    await busy(other, 1200)
    await other.waitForTimeout(50)
    await at(undefined, [...there].map(key), other)
    await (await a.app.browserWindow(page)).evaluate((w) => w.show())
    await page.waitForTimeout(50)
    await busy(page, 300)
    await page.waitForTimeout(50)
    await at(undefined, [...here].map(key))
    for (const item of menu) await at(item)
    await page.waitForTimeout(700)
    await enterInFront()
    expect(await sent(), what).toBe(0)
    await settled()
    await expect.poll(() => panel(page, 'chain').evaluate((el) => el.contains(document.activeElement)), what).toBe(true)
  }
  await inTicket()
  await enterInFront()
  expect(await sent()).toBe(1)
})

test('letters after a shortcut never get into the ticket that was left', async () => {
  a = await launch()
  await expectConnected(a.page)
  const symbol = panel(a.page, 'ticket').locator('.symbol-input input')
  await pickSymbol(panel(a.page, 'ticket'), 'MSFT')
  const quantity = panel(a.page, 'ticket').locator('[data-quantity]')
  await quantity.fill('12')
  for (const item of NEW) {
    await settled()
    await quantity.focus()
    await at(item, [{ keyCode: '7', modifiers: [] }, { keyCode: 'n', modifiers: [] }])
    await a.page.waitForTimeout(300)
    await at('Order Ticket')
    await expect(quantity).toHaveValue('12')
    await expect(symbol).toHaveValue('MSFT')
  }
})

test('the shortcut to the ticket, then ⌘↵, sends its reviewed order once', async () => {
  await reviewed()
  await at('Chart')
  await settled()
  await inTicket()
  await a.page.keyboard.press('ControlOrMeta+Enter')
  expect(await sent()).toBe(1)
})

test('keys work again when a shortcut leads nowhere, the page is busy or it is loaded anew, and none pressed before that counts', async () => {
  await reviewed()
  const { page } = a
  // something in the page takes the key, as an open menu does, and it never gets to the menu bar
  await page.evaluate(() => window.addEventListener('keydown', (e) => e.key === '3' && e.preventDefault(), true))
  const three = { keyCode: '3', modifiers: [MOD] }
  await at(undefined, [three, ENTER])
  expect(await held()).toBe(true)
  await settled()
  expect(await sent()).toBe(0)
  await expect(panel(page, 'chain')).toHaveCount(0)

  // busy for longer than anyone waits: a key pressed in that time comes to the page before the menu's message
  await (await a.app.browserWindow(page)).evaluate((w) => void w.webContents.executeJavaScript('for (const end = Date.now() + 2000; Date.now() < end; );'))
  await at('Option Chain', [{ ...ENTER, after: 1200 }, { ...ENTER, after: 300 }])
  expect(await held()).toBe(true)
  await settled()
  expect(await sent()).toBe(0)
  await expect(panel(page, 'chain')).toBeVisible()

  await inTicket()
  await at(undefined, [three])
  await settled()
  await at(undefined, [ENTER])
  expect(await sent()).toBe(1)

  // the page that was asked is gone
  await (await a.app.browserWindow(page)).evaluate((w) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    w.webContents.reload()
    Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === 'Orders').click({}, w, w.webContents)
  })
  await settled()
  await expectConnected(page)
  await panel(page, 'watchlist').locator('.symbol-input input').click()
  await page.keyboard.type('nv')
  await expect(panel(page, 'watchlist').locator('.symbol-input input')).toHaveValue('NV')
})

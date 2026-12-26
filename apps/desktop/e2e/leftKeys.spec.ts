import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// ⌘↵ sends the reviewed order of a ticket only once the user has put the keyboard into it: with a click, Tab or typing.
// A shortcut, a notice or another window that brings the ticket up never does, and any shortcut that leads away takes the
// keyboard out of it at once, however late the panel, the other window or the menu is.
// "Once per unlock" is on, so a ⌘↵ that got there would send without asking anything.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const MOD = process.platform === 'darwin' ? 'meta' : 'control'
interface Key {
  keyCode: string
  modifiers: string[]
  /** ms after the one before it */
  after?: number
}
const key = (keyCode: string, ...more: string[]): Key => ({ keyCode, modifiers: [MOD, ...more] })
const ENTER = key('Enter')
const ITEMS: Record<string, string> = {
  2: 'Chart', 3: 'Option Chain', 4: 'Order Ticket', 6: 'Orders', 8: 'Time && Sales', 9: 'Vol Surface',
  J: 'Order Quantity', N: 'New Window', T: 'Reopen Last Closed', W: 'Close Tab', '/': 'Keyboard Shortcuts'
}
/** A shortcut: the page has the key first, and then the menu bar does what its item says. */
const cut = (k: string, after?: number) => [{ ...key(k, ...(k === 'T' ? ['shift'] : [])), after }, ITEMS[k]]
/** the panels that are not on a new desk */
const NEW = { chain: '3', timesales: '8', surface: '9' }

/** One moment in the main process: keys, and menu items by their names. No key gets to the menu bar by itself, as that depends on what else is on this screen. */
const press = async (keys: (Key | string)[], page = a.page) =>
  (await a.app.browserWindow(page)).evaluate(async (window, keys) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    window.webContents.setIgnoreMenuShortcuts(true)
    for (const one of keys) {
      if (typeof one === 'string') Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === one).click({}, window, window.webContents)
      else {
        const { after, ...key } = one
        if (after) await new Promise((done) => setTimeout(done, after))
        for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, ...key } as any)
      }
    }
  }, keys)

/** Orders that went to the simulator, once whatever was on its way has had its time. */
async function sent() {
  await a.page.waitForTimeout(700)
  return a.page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.operation === 'place' && i.dispatch !== undefined).length)
}

const has = (page: Page, kind: string) => expect.poll(() => panel(page, kind).evaluate((el) => el.contains(document.activeElement)), kind)
/** A click into the ticket: it has the keys, and its order is reviewed and not sent. */
async function inTicket() {
  const ticket = panel(a.page, 'ticket')
  await a.page.locator('.dv-tab', { hasText: 'Ticket' }).click()
  await ticket.locator('.review-frozen').click()
  await has(a.page, 'ticket').toBe(true)
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
}

/** The page does nothing for so long. */
const busy = async (page: Page, ms: number) =>
  (await a.app.browserWindow(page)).evaluate((w, ms) => void w.webContents.executeJavaScript(`for (const end = Date.now() + ${ms}; Date.now() < end; );`), ms)

/** The other windows are asked for a panel, and that takes so long. */
const slowToAnswer = (ms: number) =>
  a.app.evaluate(({ ipcMain }, ms) => {
    const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => any>
    const real = handlers.get('win:askOther')!
    ipcMain.removeHandler('win:askOther')
    ipcMain.handle('win:askOther', async (...args) => {
      await new Promise((done) => setTimeout(done, ms))
      return real(...args)
    })
  }, ms)

/** The user goes to this window, by a click or ⌘`. From then on it is in front until the app shows another, whatever else is on this screen. */
const front = async (page: Page) =>
  (await a.app.browserWindow(page)).evaluate((w) => {
    const { BrowserWindow } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    const g = globalThis as any
    BrowserWindow.getFocusedWindow = () => g.__front
    for (const one of BrowserWindow.getAllWindows()) {
      if (one.__shows) continue
      one.__shows = one.show
      one.show = () => {
        g.__front = one
        one.__shows()
      }
    }
    w.show()
  })
const enterInFront = () => a.app.evaluate((_, key) => (globalThis as any).__front.webContents.sendInputEvent({ type: 'keyDown', ...key }), ENTER)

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

/** Another window with a watchlist. */
async function newWindow() {
  const [other] = await Promise.all([a.app.waitForEvent('window'), press(['New Window'])])
  await expect(panel(other, 'watchlist')).toBeVisible()
  await other.waitForTimeout(500) // its layout is kept
  return other
}
/** This panel in a window of its own. */
async function ownWindow(kind: keyof typeof NEW) {
  await press(cut(NEW[kind]))
  const group = a.page.locator('.dv-groupview').filter({ has: panel(a.page, kind) })
  const [other] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(panel(other, kind)).toBeVisible()
  await expect(panel(a.page, kind)).toHaveCount(0)
  await other.waitForTimeout(500) // its layout is kept
  return other
}

test('a shortcut and ⌘↵ without a pause send nothing, and nothing after that either until the user goes into the ticket', async () => {
  await reviewed()
  const { page } = a
  // the panels that are new here come first, the ticket itself and its quantity last
  for (const k of ['3', '8', '9', '2', '6', '/', 'N', '4', 'J']) {
    const [pressed, item] = cut(k)
    // before the menu's message, with it and after it
    await press([pressed, ENTER, item, ENTER, { ...ENTER, after: 5 }])
    await page.waitForTimeout(300)
    await press([ENTER])
    expect(await sent(), k).toBe(0)
    if (k === '/') await page.keyboard.press('Escape')
    await inTicket()
  }
  // a tab that comes back
  await press(cut('9'))
  await has(page, 'surface').toBe(true)
  await press(cut('W'))
  await expect(panel(page, 'surface')).toHaveCount(0)
  await inTicket()
  await press([...cut('T'), ENTER, { ...ENTER, after: 300 }])
  await expect(panel(page, 'surface')).toBeVisible()
  expect(await sent(), 'Reopen Last Closed').toBe(0)

  // the order was there to be sent all along
  await inTicket()
  await press([ENTER])
  expect(await sent()).toBe(1)
})

test('⌘4, Tab, ⌘↵ sends the reviewed order once', async () => {
  await reviewed()
  await press(cut('2'))
  await has(a.page, 'chart').toBe(true)
  await press([...cut('4'), ENTER])
  expect(await sent()).toBe(0)
  await a.page.keyboard.press('Tab')
  await has(a.page, 'ticket').toBe(true)
  await press([ENTER, ENTER])
  expect(await sent()).toBe(1)
})

test('a shortcut leaves the ticket also while the page or the other windows are slow', async () => {
  await reviewed()
  const { page } = a
  // the page gets to both keys late, and the menu's message comes after them
  await busy(page, 800)
  await page.waitForTimeout(50)
  await press([...cut('3'), ENTER, { ...ENTER, after: 300 }])
  expect(await sent(), 'busy').toBe(0)
  await has(page, 'chain').toBe(true)

  await slowToAnswer(80)
  // letters neither: they would start another symbol in the ticket
  const late = [{ ...ENTER, after: 35 }, { keyCode: 'n', modifiers: [] }, { keyCode: 'Tab', modifiers: [] }, { ...ENTER, after: 10 }]
  // no other window has it, and it opens here
  for (const k of [NEW.timesales, NEW.surface]) {
    await inTicket()
    await press([...cut(k), ...late])
    expect(await sent(), k).toBe(0)
  }
  // another window has it
  for (const kind of ['timesales', 'surface'] as const) {
    const other = await ownWindow(kind)
    await front(page)
    await inTicket()
    await press([...cut(NEW[kind]), ...late])
    await enterInFront()
    expect(await sent(), `${kind} in another window`).toBe(0)
    await has(other, kind).toBe(true)
  }
  await expect(panel(page, 'ticket').locator('.symbol-input input')).toHaveValue('MSFT')

  // it leads nowhere: something in the page keeps the key from the menu bar
  await inTicket()
  await press([key('3'), ENTER])
  expect(await sent(), 'nowhere').toBe(0)
  // and a click goes back at once
  await press([key('3')])
  await inTicket()
  await press([ENTER])
  expect(await sent()).toBe(1)
})

test('a ticket that ⌘4 or ⌘J brings up from another window is not ready to send, however busy its window is', async () => {
  await reviewed()
  const { page } = a
  const other = await newWindow()
  for (const ms of [0, 600])
    for (const k of ['4', 'J']) {
      await front(page)
      await inTicket()
      await front(other)
      if (ms) await busy(page, ms)
      await press(cut(k), other)
      for (let i = 0; i < 10; i++) {
        await enterInFront()
        await page.waitForTimeout(80)
      }
      expect(await sent(), `${k} ${ms}`).toBe(0)
      expect(await a.app.evaluate(async (_, id) => (globalThis as any).__front.id === id, await (await a.app.browserWindow(page)).evaluate((w) => w.id)), k).toBe(true)
    }
  // gone back to by the user, a window is as it was left
  await inTicket()
  await front(other)
  await front(page)
  await enterInFront()
  expect(await sent()).toBe(1)
})

test('of shortcuts from two windows, in whatever order they arrive, none leaves the ticket ready to send', async () => {
  await reviewed()
  const { page } = a
  const other = await ownWindow('chain')
  await front(page)
  await inTicket()
  // ⌘4 and ⌘3 there, both still on their way
  await slowToAnswer(80)
  await front(other)
  await press([...cut('4'), ...cut('3', 20)], other)
  for (let i = 0; i < 6; i++) {
    await enterInFront()
    await page.waitForTimeout(40)
  }
  expect(await sent(), 'both there').toBe(0)

  // ⌘4 there, then back here by ⌘` and ⌘3
  await front(page)
  await inTicket()
  await front(other)
  await press(cut('4'), other)
  await page.waitForTimeout(20)
  await front(page)
  await press(cut('3'))
  await page.waitForTimeout(150)
  await enterInFront()
  expect(await sent(), 'back').toBe(0)

  // Both busy: the menu has each key late, in any order, and acts on the window in front by then.
  const [TICKET, CHAIN] = ['Order Ticket', 'Option Chain']
  for (const [there, here, menu] of [
    ['3', '43', [TICKET, CHAIN, CHAIN]],
    ['3', '43', [CHAIN, TICKET, CHAIN]],
    ['3', '43', [CHAIN, CHAIN, TICKET]],
    ['43', '3', [CHAIN, TICKET, CHAIN]],
    ['43', '3', [TICKET, CHAIN, CHAIN]]
  ] as const) {
    await front(page)
    await inTicket()
    await front(other)
    await busy(other, 700)
    await page.waitForTimeout(50)
    await press([...there].map((k) => key(k)), other)
    await front(page)
    await busy(page, 300)
    await page.waitForTimeout(50)
    await press([...[...here].map((k) => key(k)), ...menu, ENTER, { ...ENTER, after: 400 }])
    await enterInFront()
    expect(await sent(), `${there} there, ${here} here, ${menu}`).toBe(0)
  }
})

test('nor do shortcuts from three windows, each of them busy', async () => {
  await reviewed()
  const { page } = a
  const b = await newWindow()
  const c = await newWindow()
  await front(page)
  await inTicket()
  await front(b)
  await busy(b, 500)
  await page.waitForTimeout(45)
  await press([key('4')], b)
  await page.waitForTimeout(75)
  await front(c)
  await page.waitForTimeout(60)
  await busy(c, 900)
  await page.waitForTimeout(45)
  await press([key('3')], c)
  await page.waitForTimeout(75)
  await front(page)
  await page.waitForTimeout(60)
  await busy(page, 850)
  await page.waitForTimeout(45)
  await press([key('4'), { ...key('3'), after: 50 }])
  await page.waitForTimeout(75)
  await press(['Order Ticket'])
  await page.waitForTimeout(530)
  await press(['Option Chain'])
  await page.waitForTimeout(420)
  await press([ENTER])
  await enterInFront()
  expect(await sent()).toBe(0)
})

test('a panel that moves back leaves the ticket beside it not ready to send', async () => {
  await reviewed()
  const { page } = a
  const other = await ownWindow('chain')
  await front(page)
  await inTicket()
  await front(other)
  await busy(page, 600)
  await Promise.all([other.waitForEvent('close'), other.getByRole('button', { name: 'Move back' }).click()])
  await press([ENTER])
  await page.waitForTimeout(300)
  await enterInFront()
  expect(await sent()).toBe(0)
  await has(page, 'chain').toBe(true)
})

test('a dialog that was open does not give the keys back to the ticket after a shortcut', async () => {
  await reviewed()
  const { page } = a
  await page.getByRole('button', { name: 'Look', exact: true }).evaluate((b: HTMLElement) => b.click())
  await expect(page.getByRole('dialog')).toBeVisible()
  await press(cut('4'))
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await press([ENTER])
  expect(await sent()).toBe(0)
  // without one, they go back to where the user had them
  await inTicket()
  await page.getByRole('button', { name: 'Look', exact: true }).evaluate((b: HTMLElement) => b.click())
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await press([ENTER])
  expect(await sent()).toBe(1)
})

test('letters after a shortcut never get into the ticket that was left', async () => {
  a = await launch()
  await expectConnected(a.page)
  const symbol = panel(a.page, 'ticket').locator('.symbol-input input')
  await pickSymbol(panel(a.page, 'ticket'), 'MSFT')
  const quantity = panel(a.page, 'ticket').locator('[data-quantity]')
  await quantity.fill('12')
  for (const k of Object.values(NEW)) {
    await quantity.focus()
    await press([...cut(k), { keyCode: '7', modifiers: [] }, { keyCode: 'n', modifiers: [] }])
    await a.page.waitForTimeout(300)
    await press(cut('4'))
    await expect(quantity).toHaveValue('12')
    await expect(symbol).toHaveValue('MSFT')
  }
})

import { expect, test, type Page } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, type Launched, type TestHooks } from './app'
import { updateProxy } from './updateProxy'

// The Settings screen: how it opens, that it never does while the app is locked, what its sections set, and that nothing behind it hears a key.
// Pairing, the protection of the lock, agents and updates have specs of their own.

let a: Launched
let keep = false
let proxy: Awaited<ReturnType<typeof updateProxy>> | undefined
test.afterEach(async () => {
  await proxy?.stop()
  if (proxy) keep = true
  proxy = undefined
  if (keep) await a.server.stop()
  keep = false
  await a?.close()
})

const hooks = <T>(fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
/** An item of the menu bar, chosen in `front`; `force` as if it had not been greyed yet. */
const choose = async (id: string, { front = a.page, force = false } = {}) =>
  (await a.app.browserWindow(front)).evaluate((window, [id, force]) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    const item = Menu.getApplicationMenu().getMenuItemById(id)
    if (force) item.enabled = true
    item.click({}, window, window.webContents)
  }, [id, force] as const)
const enabled = (id: string) => a.app.evaluate(({ Menu }, id) => Menu.getApplicationMenu()!.getMenuItemById(id)!.enabled, id)
const screen = (page = a.page) => page.getByRole('dialog', { name: 'Settings' })
const gear = (page = a.page) => page.getByRole('button', { name: 'Settings', exact: true })
const tab = (name: string) => screen().getByRole('tab', { name })
const at = (page = a.page) => screen(page).getByRole('tab', { selected: true })
const ALL = ['Look', 'Connection', 'Lock & Touch ID', 'Orders & alerts', 'Agents', 'Updates', 'Shortcuts']

async function open(opts?: Parameters<typeof launch>[0]) {
  a = await launch(opts)
  await expectConnected(a.page)
  return a.page
}
async function restart() {
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  keep = true
  return open({ home, server })
}
async function to(name: string) {
  if (!(await screen().count())) await gear().click()
  await tab(name).click()
  await expect(at()).toContainText(name)
}

test('⌘, in the menu, the gear, and each thing in sight that has a section', async () => {
  const page = await open()
  const item = await a.app.evaluate(({ Menu }) => {
    const app = Menu.getApplicationMenu()!.items[0].submenu!.items
    const i = app.findIndex((x) => x.id === 'settings')
    return { label: app[i].label, keys: app[i].accelerator, after: app.slice(0, i).filter((x) => x.type !== 'separator').map((x) => x.id || x.role) }
  })
  expect(item).toEqual({ label: 'Settings…', keys: 'CmdOrCtrl+,', after: ['about', 'update'] })

  const ways: [string, () => Promise<unknown>, string][] = [
    ['the menu', () => choose('settings'), 'Look'],
    ['the gear', () => gear().click(), 'Look'],
    ['the badge', () => page.locator('.statusbar .env').click(), 'Connection'],
    ['Agents', () => page.locator('.statusbar .agents-btn').click(), 'Agents'],
    ['Check for Updates…', () => choose('update'), 'Updates'],
    ['Keyboard Shortcuts', () => choose('shortcuts'), 'Shortcuts']
  ]
  for (const [way, go, section] of ways) {
    await go()
    await expect(at(), way).toContainText(section)
    await expect(screen().getByRole('tabpanel', { name: section })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(screen()).toHaveCount(0)
  }
  // Look has no button of its own any more
  await expect(page.locator('.statusbar').getByRole('button', { name: 'Look' })).toHaveCount(0)

  // open already: ⌘, leaves the section as it is, a named one turns to it
  await choose('shortcuts')
  await choose('settings')
  await expect(at()).toContainText('Shortcuts')
  await choose('update')
  await expect(at()).toContainText('Updates')
  await screen().getByRole('button', { name: 'Close' }).click()
  await expect(screen()).toHaveCount(0)
})

test('it opens in the window that is used, and only there', async () => {
  const page = await open()
  const opened = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))
  const pop = await opened
  await expect(panel(pop, 'orders')).toBeAttached()
  await gear(pop).click()
  await expect(at(pop)).toContainText('Look')
  await expect(screen()).toHaveCount(0)
  await pop.keyboard.press('Escape')
  await expect(screen(pop)).toHaveCount(0)
})

test('by keyboard alone: the list, a section, and back to where the keys were', async () => {
  const page = await open()
  await gear().focus()
  await page.keyboard.press('Enter')
  await expect(tab('Look')).toBeFocused()
  for (const name of ALL.slice(1)) {
    await page.keyboard.press('ArrowDown')
    await expect(tab(name)).toBeFocused()
    await expect(screen().getByRole('tabpanel', { name })).toBeVisible()
  }
  await page.keyboard.press('ArrowDown')
  await expect(tab('Shortcuts')).toBeFocused()
  await page.keyboard.press('Home')
  await expect(tab('Look')).toBeFocused()
  // one Tab from the list into the section: the list is one stop
  await page.keyboard.press('Tab')
  await expect(screen().getByRole('radio', { name: 'Graphite' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(screen().getByRole('radio', { name: 'Workstation' })).toBeChecked()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.look)).toBe('workstation')
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('.desk') && !document.activeElement.closest('.modal'))).toBe(false)
  }
  await page.keyboard.press('Escape')
  await expect(screen()).toHaveCount(0)
  await expect(gear()).toBeFocused()
})

test('while the app is locked nothing opens it, and nothing of it shows', async () => {
  a = await launch({ auth: 'wait' })
  const { page } = a
  const lock = page.locator('.lock-screen')
  await expect(lock).toBeVisible()
  for (const id of ['settings', 'update', 'shortcuts']) {
    if (id !== 'shortcuts') await expect.poll(() => enabled(id), id).toBe(false)
    await choose(id, { force: true })
  }
  await expect(gear()).toHaveCount(0)
  await page.waitForTimeout(500)
  await expect(screen()).toHaveCount(0)
  // nor does it open by itself once unlocked
  await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
  await hooks((t) => {
    t.auth = 'allow'
    t.settle!(true)
  })
  await expect(lock).toHaveCount(0)
  await expectConnected(page)
  await expect(screen()).toHaveCount(0)
  await expect.poll(() => enabled('settings')).toBe(true)

  // open when the app locks: out of sight and out of reach until it is unlocked
  await to('Connection')
  await hooks((t) => t.lockNow())
  await expect(lock).toBeVisible()
  await expect(page.locator('.settings')).toBeHidden()
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => !!document.activeElement?.closest('.settings'))).toBe(false)
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(lock).toHaveCount(0)
})

test('each section sets the real thing, and it is still so after a restart', async () => {
  let page = await open()
  const now = () =>
    a.page.evaluate(async () => {
      const { boot } = await window.tasty.init()
      const { settings } = (await window.tasty.agentStatus())!
      return { look: document.documentElement.dataset.look, lock: boot.lock.settings, readOnly: (await window.tasty.settings()).readOnly, agents: settings.enabled, cap: settings.maxNotional }
    })
  const before = await now()
  expect(before).toMatchObject({ look: 'graphite', lock: { enabled: true, idleMinutes: 5, orderAuth: 'every' }, readOnly: false, agents: false })

  await to('Look')
  await screen().getByRole('radio', { name: 'Terminal' }).check()
  await expect(tab('Look')).toContainText('Terminal')
  await to('Lock & Touch ID')
  await screen().getByLabel('Lock after').selectOption('10')
  await expect(tab('Lock & Touch ID')).toContainText('10 min')
  await screen().getByLabel('Orders').selectOption('unlock')
  await to('Orders & alerts')
  await screen().getByRole('checkbox', { name: /^Read-only mode/ }).click()
  await expect(tab('Orders & alerts')).toContainText('Read-only')
  await screen().getByRole('checkbox', { name: /^Play a sound/ }).uncheck()
  await expect(page.locator('.statusbar').getByRole('button', { name: 'Order and alert sound' })).toHaveAttribute('aria-pressed', 'false')
  await to('Agents')
  await screen().locator('input[name="agent-enabled"]').click()
  await expect(tab('Agents')).toContainText('On')
  const cap = screen().locator('input[name="agent-max-notional"]')
  await cap.fill('750')
  await cap.press('Enter')

  const after = { look: 'terminal', lock: { enabled: true, idleMinutes: 10, orderAuth: 'unlock' }, readOnly: true, agents: true, cap: 750 }
  await expect.poll(now).toEqual(after)
  page = await restart()
  await expect.poll(now).toEqual(after)
  await to('Orders & alerts')
  await expect(screen().getByRole('checkbox', { name: /^Read-only mode/ })).toBeChecked()
  await expect(screen().getByRole('checkbox', { name: /^Play a sound/ })).not.toBeChecked()
  // the sound has a button in the status bar too: the one setting
  await page.keyboard.press('Escape')
  await page.locator('.statusbar').getByRole('button', { name: 'Order and alert sound' }).click()
  await to('Orders & alerts')
  await expect(screen().getByRole('checkbox', { name: /^Play a sound/ })).toBeChecked()
})

test('the text size is the zoom of the View menu, for every window', async () => {
  const page = await open()
  const win = await a.app.browserWindow(page)
  const level = () => win.evaluate((w) => w.webContents.getZoomLevel())
  const size = screen().getByRole('group', { name: 'Text size' })
  try {
    await to('Look')
    await expect(size).toContainText('100%')
    await expect(screen().getByRole('button', { name: 'Actual size' })).toBeDisabled()
    await size.getByRole('button', { name: 'Larger' }).click()
    await expect(size).toContainText('110%')
    expect(await level()).toBe(0.5)
    // set from the menu, it is shown here
    await win.evaluate((w) => w.webContents.setZoomLevel(-0.5))
    await expect(size).toContainText('91%')
    for (const percent of [100, 110, 120, 131, 144, 158, 173]) {
      await size.getByRole('button', { name: 'Larger' }).click()
      await expect(size).toContainText(`${percent}%`)
    }
    await expect(size.getByRole('button', { name: 'Larger' })).toBeDisabled()
    // the largest still has the whole screen in reach
    await expect(size).toBeInViewport({ ratio: 0.95 })
    await expect(screen().getByRole('button', { name: 'Close' })).toBeInViewport({ ratio: 0.95 })
    await screen().getByRole('button', { name: 'Actual size' }).click()
    await expect(size).toContainText('100%')
    expect(await level()).toBe(0)
  } finally {
    // it is kept for the next app
    await win.evaluate((w) => w.webContents.setZoomLevel(0))
  }
})

test('less protection takes Touch ID, and a refused change snaps back', async () => {
  const page = await open()
  await page.evaluate(() => window.tasty.updateSettings({ readOnly: true }))
  await hooks((t) => (t.auth = 'deny'))
  const prompts = () => hooks((t) => t.prompts.length)
  const stands = () => page.evaluate(async () => ({ lock: (await window.tasty.init()).boot.lock.settings, readOnly: (await window.tasty.settings()).readOnly }))
  const before = await stands()
  let n = await prompts()

  await to('Lock & Touch ID')
  const on = screen().locator('input[name="lock-enabled"]')
  const idle = screen().getByLabel('Lock after')
  const orders = screen().getByLabel('Orders')
  const refused = screen().getByRole('alert')
  for (const [change, back] of [
    [() => on.click(), () => expect(on).toBeChecked()],
    [() => idle.selectOption('60'), () => expect(idle).toHaveValue('5')],
    [() => idle.selectOption('0'), () => expect(idle).toHaveValue('5')],
    [() => orders.selectOption('unlock'), () => expect(orders).toHaveValue('every')]
  ]) {
    await change()
    await expect.poll(prompts).toBe(++n)
    await expect(refused).toContainText('Not changed: authentication was cancelled.')
    await back()
  }
  await to('Orders & alerts')
  const readOnly = screen().getByRole('checkbox', { name: /^Read-only mode/ })
  await readOnly.click()
  await expect.poll(prompts).toBe(++n)
  await expect(refused).toContainText('Not changed: authentication was cancelled.')
  await expect(readOnly).toBeChecked()
  expect(await stands()).toEqual(before)

  // more protection asks for nothing
  await to('Lock & Touch ID')
  await idle.selectOption('2')
  await expect.poll(stands).toEqual({ ...before, lock: { ...before.lock, idleMinutes: 2 } })
  expect(await prompts()).toBe(n)
})

test('read-only is said to be on or off only once the server has it so, and a refusal is seen in any section', async () => {
  const server = await startSimServer()
  proxy = await updateProxy(server, '1.0.0', null)
  const page = await open({ server, env: proxy.env() })
  const calls = proxy.hold('server.setReadOnly')
  const box = screen().getByRole('checkbox', { name: /^Read-only mode/ })
  const word = tab('Orders & alerts')
  const badge = page.locator('.statusbar').getByText('READ-ONLY', { exact: true })
  const real = () => page.evaluate(async () => (await window.tasty.settings()).readOnly)
  const says = async (on: boolean) => {
    await expect(box).toBeChecked({ checked: on })
    await expect(word.getByText('Read-only')).toHaveCount(on ? 1 : 0)
    await expect(badge).toHaveCount(on ? 1 : 0)
    expect(await real()).toBe(on)
  }
  await to('Orders & alerts')
  for (const on of [true, false]) {
    const turning = screen().getByText(on ? 'Turning on…' : 'Turning off…')
    // refused, while another section is open
    await box.click()
    await expect.poll(() => calls.length).toBe(1)
    await expect(turning).toBeVisible()
    await says(!on)
    // a second press while the first is on its way asks for nothing
    await box.click({ force: true })
    await to('Look')
    await to('Orders & alerts')
    await expect(turning).toBeVisible()
    await to('Look')
    calls.shift()!.refuse('The disk is full')
    await expect(screen().getByRole('alert')).toHaveText('Read-only mode. The disk is full')
    await to('Orders & alerts')
    await expect(screen().getByRole('alert')).toContainText('The disk is full')
    await expect(turning).toHaveCount(0)
    await says(!on)
    expect(calls).toHaveLength(0)

    // let through, only late
    await box.click()
    await expect.poll(() => calls.length).toBe(1)
    await expect(screen().getByRole('alert')).toHaveCount(0)
    await page.waitForTimeout(500)
    await expect(turning).toBeVisible()
    await says(!on)
    calls.shift()!.go()
    await expect(turning).toHaveCount(0)
    await says(on)
  }
})

test('two windows change the lock at once: both show what is in force', async () => {
  const page = await open()
  const opened = a.app.waitForEvent('window')
  await choose('newWindow')
  const other = await opened
  await expect(gear(other)).toBeVisible()
  await hooks((t) => (t.auth = 'wait'))
  const orders = (p: Page) => screen(p).getByLabel('Orders')
  const n = await hooks((t) => t.prompts.length)
  for (const p of [page, other]) {
    await gear(p).click()
    await screen(p).getByRole('tab', { name: 'Lock & Touch ID' }).click()
    await orders(p).selectOption('unlock')
  }
  await expect.poll(() => hooks((t) => t.prompts.length)).toBe(n + 1)
  // not yet in force: not shown as if it were
  for (const p of [page, other]) await expect(orders(p)).toHaveValue('every')
  // one is accepted, the other then refused
  await hooks((t) => t.settle!(true))
  await expect.poll(() => hooks((t) => t.prompts.length)).toBe(n + 2)
  await hooks((t) => t.settle!(false))
  await expect(screen(other).getByRole('alert')).toContainText('App lock.')
  for (const p of [page, other]) await expect(orders(p)).toHaveValue('unlock')
  expect(await page.evaluate(async () => (await window.tasty.init()).boot.lock.settings.orderAuth)).toBe('unlock')
})

test('Orders & alerts says how many alerts wait, and leads to their one list, never to the ticket', async () => {
  const page = await open()
  await page.evaluate(() => window.tasty.updateLock({ orderAuth: 'unlock' }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeEnabled()
  await ticket.getByRole('button', { name: /^Send/ }).focus()
  const inTicket = () => page.evaluate(() => !!document.activeElement?.closest('[data-panel="ticket"]'))
  const list = page.getByRole('dialog', { name: 'Price alerts' })

  await choose('settings')
  await expect(screen()).toBeVisible()
  await to('Orders & alerts')
  const pane = screen().getByRole('tabpanel')
  await expect(pane).toContainText('None waiting')
  await page.evaluate(() => window.tasty.addAlert({ symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL', price: 9000 }))
  await expect(pane).toContainText('1 waiting')
  await pane.getByRole('button', { name: 'Show price alerts' }).focus()
  await page.keyboard.press('Enter')
  await expect(screen()).toHaveCount(0)
  await expect(list.locator('.alert-row')).toHaveCount(1)
  await expect.poll(() => list.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  await page.keyboard.press('Control+Enter')
  await page.keyboard.press('Escape')
  await expect(list).toHaveCount(0)
  expect(await inTicket()).toBe(false)
  await page.keyboard.press('Control+Enter')
  await page.waitForTimeout(500)
  expect(await page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined).length)).toBe(0)
  await expect(ticket.locator('.review-frozen')).toBeVisible()
})

test('a section that has more than fits is read by keyboard, also where every control is off', async () => {
  const page = await open({ permissions: 'read,preview' })
  await (await a.app.browserWindow(page)).evaluate((w) => w.setSize(720, 480))
  await to('Agents')
  const pane = screen().getByRole('tabpanel')
  await expect(pane.locator('fieldset')).toHaveAttribute('disabled')
  await page.keyboard.press('Tab')
  await expect(pane).toBeFocused()
  expect(await pane.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid')
  await page.keyboard.press('PageDown')
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(50)
  await page.keyboard.press('End')
  await expect(pane.getByText('No agent activity yet.')).toBeInViewport()
  // a section that is all in sight is no stop
  await to('Orders & alerts')
  await expect(pane).toHaveAttribute('tabindex', '-1')
})

test('an order under review survives it, and no key reaches the desk behind', async () => {
  const page = await open()
  await page.evaluate(() => window.tasty.updateLock({ orderAuth: 'unlock' }))
  const sent = (p: Page) => p.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined).length)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  const price = ticket.locator('.price-row input')
  await price.fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toBeEnabled()
  const frozen = ticket.locator('.review-frozen')
  // all but the seconds that are left
  const text = async () => (await frozen.innerText()).replace(/valid \d+s/, '')
  const terms = await text()
  await send.focus()

  const tabs = await page.locator('.dv-tab').allTextContents()
  await choose('settings')
  await expect(screen()).toBeVisible()
  for (const name of ALL) {
    await to(name)
    // even with the desk's own button or box given the focus
    for (const own of [send, price]) {
      await own.evaluate((e: HTMLElement) => e.focus())
      for (const key of ['Meta+Enter', 'Control+Enter', 'Alt+Enter']) await page.keyboard.press(key)
    }
    await at().focus()
    for (const key of ['Meta+Enter', 'Control+Enter', 'Alt+a', 'Meta+j', 'n']) await page.keyboard.press(key)
  }
  await choose('closeTab', { force: true })
  await page.waitForTimeout(800)
  expect(await sent(page)).toBe(0)
  await expect(at()).toContainText('Shortcuts')
  expect(await page.locator('.dv-tab').allTextContents()).toEqual(tabs)

  await page.keyboard.press('Escape')
  await expect(screen()).toHaveCount(0)
  expect(await text()).toBe(terms)
  // the keys are beside the ticket, not where one of them sends
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-panel="ticket"]'))).toBe(false)
  // the same review, still good to send, by the key that did nothing before
  await price.focus()
  await page.keyboard.press('Meta+Enter')
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  expect(await sent(page)).toBe(1)
})

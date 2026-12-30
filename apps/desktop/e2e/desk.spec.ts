import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { doneResult, expectConnected, launch, openResults, pairPhone, panel, phoneCancels, pickSymbol, placeOrder, results, showTab, tryPlaceOrder, type Launched, type TestHooks } from './app'

// The desk itself: how a new one opens, and that nothing which comes or goes moves it.

let a: Launched
let servers: SimServer[] = []
test.afterEach(async () => {
  await a?.close()
  for (const s of servers) await s.stop()
  servers = []
})
const simServer = async (...faults: object[]) => {
  const s = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify(faults), TDSRV_SIM_RECONCILE: '600000,600000' } })
  servers.push(s)
  return s
}

const limit = (symbol: string, price = 1) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })
const resize = async (width: number, height: number) => {
  await a.app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 0, y: 0, width: s[0]!, height: s[1]! }), [width, height] as const)
  await expect.poll(() => a.page.evaluate(() => innerWidth)).toBeLessThanOrEqual(width)
}
/** Where everything on the desk is, to the pixel: its groups, what is in them, and the bar under it. */
const desk = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.dv-groupview, [data-panel], .chart-body, .statusbar')].map((el) => {
      const r = el.getBoundingClientRect()
      return `${el.getAttribute('data-panel') ?? el.className.split(' ')[0]} ${r.x},${r.y} ${r.width}x${r.height}`
    })
  )
interface Node { type: string; size: number; data: Node[] }
/** The watchlist, the middle and the ticket in a saved layout. */
const columnsOf = (n: Node): Node[] => (n.data.length === 3 ? n.data : columnsOf(n.data.find((d) => d.type === 'branch')!))
const groupWidth = (page: Page, kind: string) => panel(page, kind).evaluate((el) => Math.round(el.closest('.dv-groupview')!.getBoundingClientRect().width))

/** The desk once it has settled in its window. */
const settled = async (page: Page) => {
  let last: string[] = []
  await expect.poll(async () => {
    const was = last
    last = await desk(page)
    return was.length > 0 && was.join() === last.join()
  }).toBe(true)
  return last
}

// A press where the page says the window is dragged never reaches the page on
// the Mac. The numbers a narrow title bar wraps out of sight lie over the tabs.
test('only the title bar drags the window, also when it is too narrow for every number', async () => {
  a = await launch({ server: await simServer() })
  await expectConnected(a.page)
  await resize(720, 480)
  await expect(a.page.locator('.titlebar .kv').first()).toBeVisible()
  const seen = await a.page.evaluate(() => {
    const drags = (el: Element, pseudo?: string) => getComputedStyle(el, pseudo).getPropertyValue('-webkit-app-region') === 'drag'
    const lowest = (els: Element[]) => Math.max(0, ...els.map((el) => el.getBoundingClientRect().bottom))
    const bar = document.querySelector('.titlebar')!
    return { drag: lowest([...document.querySelectorAll('*')].filter((el) => drags(el))), numbers: lowest([...bar.querySelectorAll('.kv')]), bar: lowest([bar]), barDrags: drags(bar, '::after') }
  })
  expect(seen.numbers, 'some numbers are wrapped below the bar').toBeGreaterThan(seen.bar)
  expect(seen.drag, 'nothing below the bar drags').toBeLessThanOrEqual(seen.bar)
  expect(seen.barDrags).toBe(true)
})

for (const [width, height] of [[720, 480], [1024, 680], [1500, 940]] as const) {
  test(`no result and no lost connection moves the desk by a pixel, in a window of ${width} by ${height}`, async () => {
    const server = await simServer({ on: 'submit', kind: 'fail-before' }, { on: 'submit', kind: 'reject-later' })
    a = await launch({ server })
    const { page } = a
    await expectConnected(page)
    await expect(panel(page, 'chart').locator('.symbol-input input')).not.toHaveValue('')
    await showTab(page, 'Positions')
    await resize(width, height)
    const before = await settled(page)
    expect(before.length).toBeGreaterThan(6)
    const more = page.locator('.results-more')

    // unknown
    await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
    await expect(results(page)).toContainText('Outcome unknown')
    expect(await desk(page), 'an unknown outcome').toEqual(before)
    // failed
    await tryPlaceOrder(page, limit('MSFT', 1.02) as any)
    await expect(more).toHaveText('1 more')
    await expect(results(page)).toContainText('Rejected: ')
    expect(await desk(page), 'a rejected order').toEqual(before)
    // done
    await placeOrder(page, limit('NVDA') as any)
    await expect(doneResult(page)).toContainText('Sent #')
    expect(await desk(page), 'a sent order').toEqual(before)
    // what worked goes by itself; the others stay
    await expect(more).toHaveText('1 more', { timeout: 10_000 })
    await expect(doneResult(page)).toHaveCount(0)
    await expect(results(page)).toContainText('Rejected: ')
    // the list opens over the desk, upward
    await openResults(page)
    await expect(results(page)).toHaveCount(2)
    expect(await desk(page), 'the open list').toEqual(before)
    const [list, bar] = [await page.locator('.results-list').boundingBox(), await page.locator('.statusbar').boundingBox()]
    expect(list!.y).toBeGreaterThan(0)
    expect(list!.y + list!.height).toBeLessThanOrEqual(bar!.y + 1)
    await page.keyboard.press('Escape')
    await expect(page.locator('.results-list')).toHaveCount(0)

    await server.stop()
    servers = []
    await expect(page.locator('.statusbar .env')).toHaveText('OFFLINE')
    const reconnect = page.locator('.statusbar').getByRole('button', { name: 'Reconnect' })
    await expect(reconnect).toBeVisible()
    // in the space right beside OFFLINE
    const [off, re] = [await page.locator('.statusbar .env').boundingBox(), await reconnect.boundingBox()]
    expect(re!.x - (off!.x + off!.width)).toBeLessThan(16)
    await expect(more).toHaveText('1 more')
    expect(await desk(page), 'offline').toEqual(before)
    // it cannot be dismissed now: the list opens and says why, whole
    await results(page).filter({ hasText: 'Rejected: ' }).getByRole('button', { name: 'Dismiss' }).click()
    const why = page.locator('.results-list .result', { hasText: 'Rejected: ' }).locator('.down')
    await expect(why).toHaveText(' · Dismiss failed: Not connected to the Tasty Desk server')
    await expect(why).toBeInViewport({ ratio: 1 })
    expect(await desk(page), 'a failed Dismiss').toEqual(before)
    await page.keyboard.press('Escape')
    await expect(results(page)).toContainText('Rejected: ')
  })
}

/** Every width a window can have, near enough. */
const WIDTHS = Array.from({ length: 73 }, (_, n) => 480 + n * 20)
/** What is wrong with the status bar of the window that is `w` wide by now. Runs in that window. */
const barFaults = (w: number, count: number) => {
  const bar = document.querySelector('.statusbar')!
  const faults: string[] = []
  const box = (el: Element) => el.getBoundingClientRect()
  const inside = (el: Element, r = box(el)) => r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.left + 1, r.top + r.height / 2)) && el.contains(document.elementFromPoint(r.right - 1, r.top + r.height / 2))
  const cut = (el: Element | null) => !!el && el.scrollWidth > el.clientWidth

  const lock = bar.querySelector('.lock-btn')!
  if (!inside(lock) || box(lock).width !== 20 || innerWidth - box(lock).right !== 8) faults.push(`Lock at ${box(lock).left}-${box(lock).right}`)
  const acts = [...bar.querySelectorAll('.results-bar .ghost, .results-bar .act')]
  if (!count !== !acts.length) faults.push(`${acts.length} of Show and Dismiss`)
  for (const el of acts) if (!inside(el) || cut(el)) faults.push(`${el.textContent} at ${box(el).left}-${box(el).right}`)

  const all = [...bar.children].filter((c) => box(c).width > 0)
  all.forEach((c, n) => {
    const r = box(c)
    if (r.left < 0 || r.right > innerWidth) faults.push(`${c.className} is outside`)
    if (n && r.left < box(all[n - 1]!).right) faults.push(`${c.className} overlaps ${all[n - 1]!.className}`)
  })
  if (box(bar).height !== 22) faults.push('height')

  // the order in which they give way: the clock, then the account and the notes, then READ-ONLY, then the buttons
  const clock = bar.querySelector('.clock')!
  const clockShown = box(clock).width > 0 && box(clock.firstElementChild!).top < box(clock).bottom
  const second = [...bar.querySelectorAll('.note, .stale, .conn-label')].some(cut)
  const readOnly = cut(bar.querySelector('.badge.warn'))
  if (clockShown && cut(clock)) faults.push('half a clock')
  if (clockShown && (second || readOnly)) faults.push('something gave way before the clock')
  if (readOnly && box(bar.querySelector('.acct-select')!).width > 24) faults.push('READ-ONLY gave way before the account')
  if ([...bar.querySelectorAll('.env, .reconnect, .agents-btn')].some(cut)) faults.push('a button is cut')
  return faults.map((f) => `${w}: ${f}`)
}

const STATES = [0, 1, 3].flatMap((count) => [false, true].flatMap((agents) => [false, true].map((readOnly) => ({ count, agents, readOnly }))))
for (const { count, agents, readOnly } of STATES) {
  test(`at any width Lock, Show and Dismiss keep their place, and nothing in the status bar overlaps: results ${count}, Agents ${agents ? 'on' : 'off'}, read-only ${readOnly ? 'on' : 'off'}`, async () => {
    const server = await simServer(...Array.from({ length: count }, () => ({ on: 'submit', kind: 'fail-before' })))
    a = await launch({ server })
    const { page, app } = a
    await expectConnected(page)
    const [pop] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name: 'Move to a new window' }).first().click()])
    await expectConnected(pop)
    for (let n = 1; n <= count; n++) await tryPlaceOrder(page, limit('MSFT', 1 + n / 100) as any)
    const bar = pop.locator('.statusbar')
    if (count) await expect(bar.locator('.results-more, .results-bar .ghost').first()).toBeVisible()
    await page.evaluate((enabled) => (window as any).tasty.updateAgent({ enabled }), agents)
    await expect(bar.locator('.agents-btn .badge.on')).toHaveCount(agents ? 1 : 0)
    await page.evaluate((r) => (window as any).tasty.updateSettings({ readOnly: r }), readOnly)
    await expect(bar.getByText('READ-ONLY')).toHaveCount(readOnly ? 1 : 0)
    const win = await app.browserWindow(pop)

    const sweep = async (state: string) => {
      const faults = await win.evaluate(
        async (w, { widths, check, count }) => {
          const found: string[] = []
          for (const width of widths) {
            w.setBounds({ x: 0, y: 0, width, height: 380 })
            found.push(
              ...(await w.webContents.executeJavaScript(`(async () => {
                const frame = () => new Promise((r) => requestAnimationFrame(r))
                for (let n = 0; innerWidth !== ${width}; n++) { if (n > 300) return ['the window is ' + innerWidth + ', not ${width}']; await frame() }
                await frame(); await frame()
                return (${check})(${width}, ${count})
              })()`))
            )
          }
          return found
        },
        { widths: WIDTHS, check: barFaults.toString(), count }
      )
      expect(faults, state).toEqual([])
    }
    await sweep('online')

    // refused says the most: OFFLINE, Reconnect and why
    server.cli(['devices', 'revoke', JSON.parse(server.cli(['devices', 'list', '--json']))[0].id, '--yes'])
    const reconnect = bar.getByRole('button', { name: 'Reconnect' })
    await expect(bar.getByText('The server refused this device')).toBeAttached()
    await expect(reconnect).toBeVisible()
    await sweep('refused')

    // "Connecting…" lasts a second and a half: here until all is measured
    await pop.evaluate(() => {
      const real = window.setTimeout
      window.setTimeout = ((f: () => void, ms?: number, ...rest: unknown[]) => (ms === 1500 ? (Object.assign(window, { tried: f }), 0) : real(f, ms, ...rest))) as typeof setTimeout
    })
    await reconnect.click()
    await expect(bar.getByRole('button', { name: 'Connecting…' })).toBeVisible()
    await expect(bar.getByText('The server refused this device')).toBeAttached()
    await sweep('reconnecting')

    await server.stop()
    servers = []
    await pop.evaluate(() => (window as any).tried())
    await reconnect.click()
    await expect(bar.getByText('The server refused this device')).toHaveCount(0)
    await pop.evaluate(() => (window as any).tried())
    await expect(reconnect).toBeVisible()
    await sweep('offline')
  })
}

/** Every outcome there is to show: what the bar says of it, and what it is made of. */
const OUTCOMES: Record<string, object> = {
  'Sending…': { outcome: 'pending' },
  'Sent #1000': { outcome: 'accepted', broker: { orderId: '1000' } },
  'Change sent': { operation: 'replace', outcome: 'accepted' },
  'Cancel requested': { operation: 'cancel', outcome: 'accepted', broker: { cancelResult: 'requested' } },
  Cancelled: { operation: 'cancel', outcome: 'accepted', broker: { cancelResult: 'cancelled' } },
  'Outcome unknown': { outcome: 'unknown' },
  'No longer exists': { outcome: 'unknown', gone: true, error: 'The simulator was restarted; this order no longer exists.' },
  Rejected: { outcome: 'rejected', error: 'Your account does not have the buying power this order needs. Lower its size or add funds.' },
  Refused: { outcome: 'refused', error: 'The order changed since it was reviewed' },
  Denied: { outcome: 'denied', error: 'Orders are off for this device' },
  'Not sent': { outcome: 'reviewed', error: 'Touch ID was cancelled' },
  'Expired before it was sent': { outcome: 'expired' },
  'FILLED before the cancel took effect': { operation: 'cancel', outcome: 'settled', broker: { cancelResult: 'filled', orders: [{ id: '1000', status: 'Filled' }] } },
  'partly filled, rest cancelled': { operation: 'cancel', outcome: 'settled', broker: { cancelResult: 'partial', orders: [{ id: '1000', status: 'Cancelled', quantity: 10, filledQuantity: 5 }] } },
  'the orders ended differently': { operation: 'cancel', outcome: 'settled', broker: { cancelResult: 'mixed', orders: [{ id: '1000', status: 'Filled' }, { id: '1001', status: 'Expired' }] } },
  'ended without a confirmed cancel': { operation: 'cancel', outcome: 'settled', broker: { cancelResult: 'other', orders: [{ id: '1000', status: 'Expired' }] } },
  ALARM: { alarm: 'critical' },
  Warning: { alarm: 'warning' }
}

test('what happened is whole in the status bar at every width a desk can have, whatever else is in it', async () => {
  test.setTimeout(240_000)
  const server = await simServer()
  a = await launch({ server })
  const { page, app } = a
  await expectConnected(page)
  const win = await app.browserWindow(page)
  /** Puts one more outcome in this window, as main would, newer than all others. */
  let at = Date.now() + 3_600_000
  const show = (made: object) =>
    win.evaluate(
      (w, { made, at }) => {
        if ('alarm' in made) return w.webContents.send('server:alarm', { level: made.alarm, time: at, message: 'The result of an order came back but could not be saved on the server. Check the order at tastytrade before you send it again.' })
        const operation = (made as { operation?: string }).operation ?? 'place'
        const summary = [...(operation === 'cancel' ? ['Cancel order #1000'] : operation === 'replace' ? ['Change order #1000 (Live, Limit $1.00 debit, Day) to:'] : []), 'Buy to Open 10 SPY 271215C00900000 (Equity Option)', 'Limit $1.01 debit, Day', 'Account 5WT00001']
        const intent = { id: `made-${at}`, operation, accountNumber: '5WT00001', env: 'mock', own: true, followed: true, summary, warnings: [], createdAt: at, updatedAt: at, ...made, ...('broker' in made ? { broker: { orders: [], ...(made.broker as object) } } : {}) }
        w.webContents.send('intent:update', intent)
        w.webContents.send('intent:results', [{ id: intent.id, at, accountNumber: '5WT00001', intent }])
      },
      { made, at: at++ }
    )

  const sweep = async (state: string, only = (_said: string) => true) => {
    for (const [said, made] of Object.entries(OUTCOMES).filter(([said]) => only(said))) {
      await show(made)
      const what = page.locator('.results-bar .outcome')
      await expect(what, state).toHaveText(said)
      const faults = await win.evaluate(
        async (w, said) => {
          const found: string[] = []
          for (const width of [720, 740, 760, 761, 780, 800, 801, 820, 840, 841, 900, 901, 1000, 1001, 1024, 1100, 1101, 1120, 1280, 1440, 1512, 1920]) {
            w.setBounds({ x: 0, y: 0, width, height: 480 })
            found.push(
              ...(await w.webContents.executeJavaScript(`(async () => {
                const frame = () => new Promise((r) => requestAnimationFrame(r))
                for (let n = 0; innerWidth !== ${width}; n++) { if (n > 300) return ['the window is ' + innerWidth + ', not ${width}']; await frame() }
                await frame(); await frame()
                const el = document.querySelector('.results-bar .outcome')
                if (!el) return ['${width}: not there']
                const r = el.getBoundingClientRect()
                const at = (x) => el.contains(document.elementFromPoint(x, r.top + r.height / 2))
                const words = document.createRange()
                words.selectNodeContents(el)
                const need = words.getBoundingClientRect()
                const whole = el.textContent === ${JSON.stringify(said)} && el.scrollWidth <= el.clientWidth && need.width > 10 && need.height < 20 && at(r.left + 1) && at(r.right - 1)
                const out = [...document.querySelectorAll('.statusbar :is(.ghost, .results-more, .env, .reconnect, .agents-btn, .lock-btn, .badge.warn)')].filter((b) => b.getBoundingClientRect().right > innerWidth || b.scrollWidth > b.clientWidth)
                const only = [...document.querySelectorAll('.statusbar > .badge.warn')].filter((b) => ${width} > 800 && !b.checkVisibility())
                return [...only.map(() => '${width}: no READ-ONLY'), ...(whole ? [] : ['${width}: ' + el.textContent + ' ' + el.clientWidth + ' of ' + el.scrollWidth]), ...out.map((b) => '${width}: ' + b.className + ' ' + b.clientWidth + ' of ' + b.scrollWidth)]
              })()`))
            )
          }
          return found
        },
        said
      )
      expect.soft(faults, `${said}, ${state}`).toEqual([])
    }
  }
  /** The other looks have type of other widths: the longest outcomes tell. */
  const sweepLooks = async (state: string) => {
    for (const look of ['workstation', 'terminal', 'daylight', 'graphite']) {
      await page.evaluate((l) => (window as any).tasty.setLook(l), look)
      await expect(page.locator('html')).toHaveAttribute('data-look', look)
      if (look !== 'graphite') await sweep(`${state}, ${look}`, (said) => said.length > 24)
    }
  }
  await sweep('a calm desk')

  // The most the bar can say, in letters 7% wider than here.
  await page.addStyleTag({ content: '.statusbar, .statusbar * { letter-spacing: 0.4px !important }' })
  await page.evaluate(() => Promise.all([(window as any).tasty.updateAgent({ enabled: true }), (window as any).tasty.updateSettings({ readOnly: true })]))
  await expect(page.locator('.statusbar').getByText('READ-ONLY')).toBeAttached()
  await expect(page.locator('.agents-btn .badge.on')).toBeAttached()
  await sweep('a full bar')
  await sweepLooks('a full bar')
  server.cli(['devices', 'revoke', JSON.parse(server.cli(['devices', 'list', '--json']))[0].id, '--yes'])
  await expect(page.locator('.statusbar').getByText('The server refused this device')).toBeAttached()
  await expect(page.locator('.statusbar').getByRole('button', { name: 'Reconnect' })).toBeAttached()
  await sweep('a full bar, refused')
  await sweepLooks('a full bar, refused')
})

for (const { beside, wide } of [
  { beside: 'a result', wide: 1280 },
  { beside: 'order news', wide: 820 }
])
  test(`beside ${beside} the gear gives way in a narrow window: ⌘, and the badge of the server open Settings, and what is wrong with the server is whole, READ-ONLY or not`, async () => {
    const server = await simServer({ on: 'submit', kind: 'fail-before' })
    a = await launch({ server })
    const { page, app } = a
    await expectConnected(page)
    const [pop] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name: 'Move to a new window' }).first().click()])
    await expectConnected(pop)
    const bar = pop.locator('.statusbar')
    const [env, gear] = [bar.locator('.env'), bar.locator('.settings-btn')]
    const win = await app.browserWindow(pop)
    const send = (channel: string, data: unknown) => win.evaluate((w, [channel, data]) => w.webContents.send(channel as string, data), [channel, data] as const)
    const size = async (width: number) => {
      await win.evaluate((w, width) => w.setBounds({ x: 0, y: 0, width, height: 380 }), width)
      await pop.waitForFunction((width) => innerWidth === width, width)
    }
    await size(480)
    await expect(gear).toBeInViewport({ ratio: 1 })
    if (beside === 'a result') {
      await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
      await expect(bar.locator('.results-more')).toContainText('1 result')
    } else {
      const at = Date.now()
      await send('news:update', { items: [{ id: '5WT00001:1', accountNumber: '5WT00001', orderId: '1', kind: 'fill', words: 'Bought 10 AAPL', price: ' at 182.41', at, told: at }], muted: false })
      await expect(bar.locator('.news-words')).toHaveText('Bought 10 AAPL')
    }

    const chosen = pop.getByRole('dialog', { name: 'Settings' }).getByRole('tab', { selected: true })
    const shut = async () => {
      await pop.keyboard.press('Escape')
      await expect(chosen).toHaveCount(0)
    }
    await expect(gear).toBeHidden()
    await env.click()
    await expect(chosen).toContainText('Connection')
    await shut()
    await win.evaluate((w) => {
      const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
      Menu.getApplicationMenu().getMenuItemById('settings').click({}, w, w.webContents)
    })
    await expect(chosen).toContainText('Look')
    await shut()
    await size(wide)
    await expect(gear).toBeInViewport({ ratio: 1 })

    await page.evaluate(() => Promise.all([(window as any).tasty.updateAgent({ enabled: true }), (window as any).tasty.updateSettings({ readOnly: true })]))
    await expect(bar.getByText('READ-ONLY')).toBeAttached()
    await expect(bar.locator('.agents-btn .badge.on')).toBeAttached()
    /** In every look at the width where the name of a server that is up goes beside order news, and in the smallest window. */
    const states = async (state: string, up = false) => {
      for (const look of ['workstation', 'terminal', 'daylight', 'graphite']) {
        await page.evaluate((l) => (window as any).tasty.setLook(l), look)
        await expect(pop.locator('html')).toHaveAttribute('data-look', look)
        if (state === 'offline') {
          // When the ? gives way, Agents itself must still warn that access is unknown.
          const resultWidth = look === 'workstation' || look === 'terminal' ? 860 : 740
          await size(beside === 'order news' ? 700 : resultWidth)
          const agents = bar.locator('.agents-btn')
          await expect(agents).toBeInViewport({ ratio: 1 })
          await expect(agents).toHaveText('Agents?')
          await expect(agents.locator('.badge.unknown')).toBeHidden()
          const warn = await agents.evaluate((el) => {
            const style = document.createElement('span').style
            style.color = getComputedStyle(el).getPropertyValue('--warn')
            return style.color
          })
          await expect(agents, look).toHaveCSS('color', warn)
        }
        for (const width of [540, 480]) {
          await size(width)
          const what = `${state}, ${look}, ${width}`
          await expect(gear, what).toBeHidden()
          if (up && beside === 'order news') {
            await expect(env, what).toBeHidden()
            await expect(pop.locator('.titlebar .env-tag'), what).toBeInViewport({ ratio: 1 })
            continue
          }
          await expect(env, what).toBeInViewport({ ratio: 1 })
          expect(await env.evaluate((el) => el.scrollWidth - el.clientWidth), `${what}: the badge is cut`).toBeLessThanOrEqual(0)
        }
      }
    }
    await states('up', true)
    const status = await pop.evaluate(() => (window as any).tasty.status())
    await send('status:update', { ...status, env: 'unknown' })
    await expect(env).toHaveText('UNKNOWN')
    await states('unknown')
    await server.stop()
    servers = []
    await expect(env).toHaveText('OFFLINE')
    await states('offline')
    const updates = await pop.evaluate(async () => (await (window as any).tasty.init()).boot.updates)
    await send('update:state', { ...updates, server: { ...updates.server, restarting: true } })
    await expect(env).toHaveText('SERVER IS UPDATING')
    await states('updating')
  })

test('an unknown bracket is told from a plain order in Orders and in the question, by its exits', async () => {
  a = await launch({ server: await simServer({ on: 'submit', kind: 'fail-before' }, { on: 'submit', kind: 'fail-before' }) })
  const { page } = a
  await expectConnected(page)
  await page.evaluate(async (entry) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', clientRequestId: crypto.randomUUID(), bracket: { entry, takeProfit: 500, stopLoss: 0.5, exitTif: 'GTC' } })
    return t.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
  }, limit('MSFT', 1.01))
  await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
  await showTab(page, 'Orders')
  const notices = panel(page, 'orders').locator('.inflight-row')
  await expect(notices).toHaveCount(2)
  const bracket = 'Bracket: Buy to Open 1 MSFT, limit 1.01, exits (GTC): take profit 500.00, stop loss 0.50'
  const one = notices.filter({ has: page.getByText(bracket, { exact: true }) })
  await expect(one).toHaveCount(1)
  await expect(notices.filter({ has: page.getByText('Buy to Open 1 MSFT, limit 1.01', { exact: true }) })).toHaveCount(1)
  await one.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.getByRole('alertdialog')).toContainText(bracket)
})

test('dismissing an unknown order asks, and is the same in Orders and in the status bar', async () => {
  a = await launch({ server: await simServer({ on: 'submit', kind: 'fail-before' }, { on: 'submit', kind: 'fail-before' }) })
  const { page } = a
  await expectConnected(page)
  await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const notice = orders.locator('.inflight-row')
  await expect(notice).toHaveCount(1)
  await expect(notice.locator('.inflight-what > *')).toHaveText(['Outcome unknown', 'Buy to Open 1 MSFT, limit 1.01', /^checked \d\d:\d\d:\d\d$/, 'it will not be sent again'])
  await expect(notice.getByRole('button')).toHaveText(['Recheck', 'Dismiss'])
  await expect(results(page)).toContainText('Outcome unknown')

  const dialog = page.getByRole('alertdialog')
  for (const place of [notice, results(page)]) {
    await place.getByRole('button', { name: 'Dismiss' }).click()
    await expect(dialog).toContainText('Is it certain what became of this order?')
    await dialog.getByRole('button', { name: 'Keep' }).click()
    await expect(notice).toHaveCount(1)
    await expect(results(page)).toHaveCount(1)
  }
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await dialog.getByRole('button', { name: 'I checked, dismiss' }).click()
  await expect(notice).toHaveCount(0)
  await expect(results(page)).toHaveCount(0)
})

test('a cancelled Touch ID is said once', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await placeOrder(page, limit('MSFT') as any)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('1.5')
  await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
  await a.app.evaluate(() => void (((globalThis as any).__tastyTest as TestHooks).auth = 'deny'))
  await orders.getByRole('button', { name: 'Send change' }).click()
  await expect(results(page).locator('.verdict')).toHaveText('Not sent: Touch ID was cancelled')
})

test('a changed price brings its review, with Send, into view in a low Orders panel', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  for (const s of ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL', 'AMD']) await placeOrder(page, limit(s) as any)
  await resize(1024, 560)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const row = orders.locator('tbody tr', { hasText: '1.00 db' })
  await expect(row).toHaveCount(8)
  // the row at the lower edge of what the panel shows, where a review below it is out of sight
  const at = await row.evaluateAll((all) => {
    const foot = all[0]!.closest('.scroll, .panel-body, [data-panel]')!.getBoundingClientRect().bottom
    return Math.max(0, all.findLastIndex((r) => r.getBoundingClientRect().bottom <= foot))
  })
  await row.nth(at).getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('1.5')
  await orders.getByLabel('New limit price').press('Enter')
  const send = orders.getByRole('button', { name: 'Send change' })
  await expect(send).toBeInViewport({ ratio: 1 })
  await expect(orders.locator('.frozen-change')).toBeInViewport({ ratio: 1 })
})

/** What of a review cannot be seen or pressed: its buttons as it is, each of its lines by scrolling them. */
const reviewFaults = (page: Page) =>
  panel(page, 'orders').evaluate(async (el) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    await frame()
    const faults: string[] = []
    const seen = (x: Element) => {
      const r = x.getBoundingClientRect()
      return [r.top + 1, r.bottom - 1].every((y) => r.width > 0 && x.contains(document.elementFromPoint(r.left + r.width / 2, y)))
    }
    const buttons = [...el.querySelectorAll('.frozen-change button')]
    if (buttons.length !== 2) return [`${buttons.length} buttons`]
    const list = el.querySelector('.scroll')!
    const was = list.scrollTop
    for (const top of [was, 0, 1e6, was]) {
      list.scrollTop = top
      await frame()
      for (const b of buttons) if (!seen(b)) faults.push(`${b.textContent} with the list at ${list.scrollTop}`)
    }
    const says = el.querySelector('.frozen-change > .says') ?? el.querySelector('.frozen-change')!
    for (const line of [...says.children].filter((c) => !c.matches('.inline-confirm'))) {
      const box = says.getBoundingClientRect()
      if (line.getBoundingClientRect().right > box.right + 1) faults.push(`"${line.textContent}" is cut`)
      // its first row, then its last
      for (const end of ['top', 'bottom'] as const) {
        says.scrollTop += line.getBoundingClientRect()[end] - box[end]
        await frame()
        const r = line.getBoundingClientRect()
        const y = end === 'top' ? r.top : r.bottom - 14
        if (y < box.top - 1 || y + 14 > box.bottom + 1 || !line.contains(document.elementFromPoint(r.left + 3, y + 7))) faults.push(`the ${end} of "${line.textContent}" is not readable`)
      }
    }
    says.scrollTop = 0
    return faults
  })

for (const [width, height, where] of [[720, 480, 'desk'], [800, 560, 'desk'], [1024, 680, 'desk'], [480, 380, 'window of its own']] as const) {
  test(`Send change and Discard stay in view while a change is reviewed, in a ${where} of ${width} by ${height}, whatever Orders says above it`, async () => {
    a = await launch({ server: await simServer(...Array.from({ length: 3 }, () => ({ on: 'cancel', kind: 'fail-before' }))) })
    const { page, app } = a
    await expectConnected(page)
    const phone = await pairPhone(a.server, 'all')
    const ids: string[] = []
    for (const s of ['AAPL', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL']) ids.push((await placeOrder(page, limit(s) as any)).intent.broker.orderId)
    await showTab(page, 'Orders')
    let at = page
    if (where === 'desk') await resize(width, height)
    else {
      const group = page.locator('.dv-groupview').filter({ has: panel(page, 'orders') })
      ;[at] = await Promise.all([app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
      await expectConnected(at)
      await (await app.browserWindow(at)).evaluate((w, [width, height]) => w.setBounds({ width: width!, height: height! }), [width, height])
      await expect.poll(() => at.evaluate(() => innerWidth)).toBe(width)
    }
    const orders = panel(at, 'orders')
    const row = orders.locator('tbody tr', { hasText: '1.00 db' })
    await expect(row).toHaveCount(6)
    await row.nth(3).getByText('1.00 db').click()
    await orders.getByLabel('New limit price').fill('1.5')
    await orders.getByLabel('New limit price').press('Enter')
    await expect(orders.locator('.frozen-change')).toContainText('to 1.50')
    expect(await reviewFaults(at), 'alone').toEqual([])
    // answers get lost while it is read, all about other orders: a change waits for a cancel of its own
    for (let n = 1; n <= 3; n++) {
      await phoneCancels(phone, ids[n + 2]!)
      await expect(orders.locator('.inflight-row')).toHaveCount(n)
      expect(await reviewFaults(at), `with ${n} unknown`).toEqual([])
    }
    // the notices are still there, to read and to press: scrolled to again when the first check of one makes it higher meanwhile
    await expect(async () => {
      await orders.locator('.inflight-row').last().getByRole('button', { name: 'Recheck' }).scrollIntoViewIfNeeded()
      await expect(orders.locator('.inflight-row').last().getByRole('button', { name: 'Recheck' })).toBeInViewport({ ratio: 1, timeout: 1000 })
    }).toPass({ timeout: 15_000 })
    // and orders come and go
    await placeOrder(page, limit('AMD', 2) as any)
    await expect(orders.locator('tbody tr', { hasText: 'AMD' })).toHaveCount(1)
    expect(await reviewFaults(at), 'with another order').toEqual([])
    phone.close()
    if (width === 720) {
      // the list as low as its divider goes: the review stays, and all above it is reached by scrolling the panel
      const g = await orders.evaluate((el) => el.closest('.dv-groupview')!.getBoundingClientRect().toJSON())
      await page.mouse.move(g.x + g.width / 2, g.y)
      await page.mouse.down()
      await page.mouse.move(g.x + g.width / 2, g.y + 300, { steps: 6 })
      await page.mouse.up()
      await expect.poll(() => orders.locator('.panel').evaluate((el) => el.clientHeight)).toBeLessThan(100)
      // the first notice is seen without scrolling
      for (const name of ['Recheck', 'Dismiss']) await expect(orders.locator('.inflight-row').first().getByRole('button', { name })).toBeInViewport({ ratio: 1 })
      for (const b of await orders.locator('.notices button, .toolbar button').all()) {
        await b.click({ trial: true, timeout: 2000 })
        expect(await reviewFaults(at), `lowest, at ${await b.textContent()}`).toEqual([])
      }
    }
    await orders.getByRole('button', { name: 'Send change' }).click()
    await expect(orders.locator('.frozen-change')).toHaveCount(0)
    await expect(orders.locator('tbody tr', { hasText: '1.50 db' })).toHaveCount(1)
  })
}

test('moving the ticket out gives its width to the middle, and takes it back from there', async () => {
  a = await launch()
  const { page, app } = a
  await expectConnected(page)
  await resize(1512, 900)
  await settled(page)
  const widths = async () => ({ watchlist: await groupWidth(page, 'watchlist'), middle: await groupWidth(page, 'chart') })
  const before = await widths()
  const ticket = await groupWidth(page, 'ticket')
  const group = (kind: string) => page.locator('.dv-groupview').filter({ has: page.locator(`[data-panel="${kind}"]`) })
  await Promise.all([app.waitForEvent('window'), group('ticket').getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(panel(page, 'ticket')).toHaveCount(0)
  await settled(page)
  const near = (now: number, was: number) => expect(Math.abs(now - was), `${now}, not ${was}`).toBeLessThanOrEqual(2)
  let now = await widths()
  near(now.watchlist, before.watchlist)
  near(now.middle, before.middle + ticket)

  // back: added to the chart, then dragged to the right edge of the desk
  await group('chart').getByRole('button', { name: 'Add panel' }).click()
  await page.locator('.add-menu').getByText('Order Ticket').click()
  const tab = page.locator('.dv-tab', { hasText: 'Ticket' })
  await expect(tab).toHaveCount(1)
  near(await groupWidth(page, 'watchlist'), before.watchlist)
  const body = (await panel(page, 'ticket').evaluate((el) => { const r = el.closest('.dv-groupview')!.getBoundingClientRect(); return { x: r.right - 12, y: r.top + r.height / 2 } }))
  await tab.hover()
  await page.mouse.down()
  await page.mouse.move(body.x - 60, body.y, { steps: 8 })
  await page.mouse.move(body.x, body.y, { steps: 8 })
  await page.mouse.up()
  await expect(panel(page, 'chart')).toBeVisible()
  await settled(page)
  now = await widths()
  near(now.watchlist, before.watchlist)
  near(await groupWidth(page, 'ticket'), ticket)
  near(now.middle, before.middle)
})

/** Drag a panel's tab to one side of the group another panel is in. */
const dragTab = async (page: Page, tab: string, to: string, side: 'left' | 'right' | 'below') => {
  const r = await panel(page, to).evaluate((el) => el.closest('.dv-groupview')!.getBoundingClientRect().toJSON())
  const x = side === 'left' ? r.x + 12 : side === 'right' ? r.right - 12 : r.x + r.width / 2
  const y = side === 'below' ? r.bottom - 12 : r.y + r.height / 2
  const groups = await page.locator('.dv-groupview').count()
  await page.locator('.dv-tab', { hasText: tab }).hover()
  await page.mouse.down()
  await page.mouse.move(side === 'left' ? x + 60 : side === 'right' ? x - 60 : x, side === 'below' ? y - 60 : y, { steps: 8 })
  await page.mouse.move(x, y, { steps: 8 })
  await page.mouse.up()
  await settled(page)
  return (await page.locator('.dv-groupview').count()) - groups
}

for (const [tab, side, to] of [
  ['Account', 'right', 'chart'],
  ['Orders', 'below', 'watchlist'],
  ['Orders', 'below', 'ticket'],
  // a column of its own, between two others and at the edge
  ['Account', 'left', 'ticket'],
  ['Account', 'right', 'ticket']
] as const) {
  test(`${tab} dragged ${side} ${side === 'below' ? '' : 'of '}the ${to} squeezes nothing`, async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    await resize(1500, 940)
    await settled(page)
    const widths = async () => ({ watchlist: await groupWidth(page, 'watchlist'), chart: await groupWidth(page, 'chart'), ticket: await groupWidth(page, 'ticket') })
    const before = await widths()
    expect(await dragTab(page, tab, to, side)).toBe(1)
    const now = await widths()
    const moved = await groupWidth(page, tab.toLowerCase())
    const said = JSON.stringify({ before, now, moved })
    const near = (x: number, y: number) => expect(Math.abs(x - y), said).toBeLessThanOrEqual(2)
    near(now.watchlist, before.watchlist)
    near(now.ticket, before.ticket)
    if (side === 'below') {
      near(now.chart, before.chart)
      near(moved, before[to])
    } else {
      near(now.chart + moved, before.chart)
      expect(now.chart, said).toBeGreaterThan(before.chart * 0.6)
      expect(moved, said).toBeGreaterThanOrEqual(160)
    }
  })
}

test('a panel that moves with its whole group fits the column it lands in, and has its own width beside the chart again', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(1500, 940)
  await settled(page)
  const widths = async () => ({ watchlist: await groupWidth(page, 'watchlist'), chart: await groupWidth(page, 'chart'), ticket: await groupWidth(page, 'ticket') })
  const near = (now: number, was: number) => expect(Math.abs(now - was), `${now}, not ${was}`).toBeLessThanOrEqual(2)
  const { watchlist, chart, ticket } = await widths()
  await dragTab(page, 'Ticket', 'chart', 'left')
  let now = await widths()
  near(now.watchlist, watchlist)
  near(now.ticket, ticket)
  near(now.chart, chart)
  await dragTab(page, 'Ticket', 'watchlist', 'below')
  now = await widths()
  near(now.watchlist, watchlist)
  near(now.ticket, watchlist)
  near(now.chart, chart + ticket)
})

test('the chart moved to a column of its own takes most of the room there', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(1500, 940)
  await settled(page)
  const [watchlist, chart, ticket] = [await groupWidth(page, 'watchlist'), await groupWidth(page, 'chart'), await groupWidth(page, 'ticket')]
  const tab = (await page.locator('.dv-groupview').filter({ has: panel(page, 'chart') }).locator('.dv-tab').textContent())!
  await dragTab(page, tab, 'ticket', 'below')
  expect(Math.abs((await groupWidth(page, 'ticket')) - ticket)).toBeLessThanOrEqual(2)
  await dragTab(page, tab, 'positions', 'right')
  expect(Math.abs((await groupWidth(page, 'watchlist')) - watchlist)).toBeLessThanOrEqual(2)
  expect(Math.abs((await groupWidth(page, 'ticket')) - ticket)).toBeLessThanOrEqual(2)
  expect(await groupWidth(page, 'chart')).toBeGreaterThan(chart * 0.6)
})

test('the keyboard frame around the watchlist is painted on all four sides', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const rows = panel(page, 'watchlist').locator('.grid-scroll')
  await rows.click({ position: { x: 40, y: 60 } })
  await page.keyboard.press('ArrowDown')
  await expect(rows).toBeFocused()
  /** How much of each edge is in the colour of the frame. */
  const sides = async () => {
    const png = (await rows.screenshot()).toString('base64')
    return rows.evaluate(async (el, png) => {
      const img = new Image()
      img.src = `data:image/png;base64,${png}`
      await img.decode()
      const c = document.createElement('canvas')
      const scale = img.width / el.getBoundingClientRect().width
      const [w, h] = [Math.round(el.clientWidth * scale), Math.round(el.clientHeight * scale)]
      ;[c.width, c.height] = [img.width, img.height]
      const g = c.getContext('2d')!
      const paint = (color: string) => ((g.fillStyle = color), g.fillRect(0, 0, 1, 1), [...g.getImageData(0, 0, 1, 1).data])
      const accent = paint(getComputedStyle(el).getPropertyValue('--accent').trim())
      g.drawImage(img, 0, 0)
      const share = (x: number, y: number, dx: number, dy: number, n: number) => {
        let hits = 0
        for (let i = 0; i < n; i++) if ([...g.getImageData(x + dx * i, y + dy * i, 1, 1).data].every((v, k) => Math.abs(v - accent[k]!) < 12)) hits++
        return Math.round((hits / n) * 100)
      }
      return { top: share(0, 0, 1, 0, w), right: share(w - 1, 0, 0, 1, h), bottom: share(0, h - 1, 1, 0, w), left: share(0, 0, 0, 1, h) }
    }, png)
  }
  await expect.poll(sides).toEqual({ top: 100, right: 100, bottom: 100, left: 100 })
})

test('a new desk opens with the first watchlist symbol, room for it, and a bracket that shows what it does', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  const first = await page.evaluate(async () => (await window.tasty.init()).boot.watchlists.lists[0]!.items[0]!)
  await expect(chart.locator('.symbol-input input')).toHaveValue(first.symbol)
  await expect(panel(page, 'ticket').locator('.symbol-input input')).toHaveValue(first.symbol)
  const inner = await page.evaluate(() => innerWidth)
  expect(Math.abs((await groupWidth(page, 'watchlist')) - Math.min(380, inner * 0.28))).toBeLessThanOrEqual(2)
  expect(Math.abs((await groupWidth(page, 'ticket')) - Math.min(340, inner * 0.27))).toBeLessThanOrEqual(2)
  // the dock below is high enough for a chain's dates and a vol surface's curves, wherever the window is
  const [tall, dock] = await page.evaluate(() => [innerHeight, document.querySelector('.dv-groupview:has([data-panel="positions"])')!.getBoundingClientRect().height])
  if (tall! >= 675) expect(dock).toBeGreaterThanOrEqual(278)
  // the plot says the last price itself
  await expect(chart.locator('.quote-head')).toHaveCount(0)

  await page.evaluate(async () => {
    const i = await (window as any).tasty.preview({ accountNumber: '5WT00001', clientRequestId: crypto.randomUUID(), bracket: { entry: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }] }, takeProfit: 300, stopLoss: 0.5, exitTif: 'GTC' } })
    await (window as any).tasty.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
  })
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await expect(orders.getByRole('button', { name: /^Cancel/ }).first()).toBeVisible()
  /** What lies under a button or outside the window, of the headings and of every order's status. */
  const covered = () =>
    orders.evaluate((el) => {
      const rows = [...el.querySelectorAll('tbody tr')]
      const buttons = rows.flatMap((r) => [...r.querySelectorAll('td.actions button')]).map((b) => b.getBoundingClientRect())
      const hidden = (cell: Element) => {
        const text = document.createRange()
        text.selectNodeContents(cell)
        const r = text.getBoundingClientRect()
        return r.width === 0 || r.right > innerWidth || buttons.some((b) => b.left < r.right - 1 && b.right > r.left + 1)
      }
      return { rows: rows.length, hidden: [...el.querySelectorAll('thead th:is(:nth-child(7), .fill), tbody td:nth-child(7)')].filter(hidden).map((c) => c.textContent) }
    })
  // The middle as wide as on a new desk of 1500, also where the screen let the window open no wider than itself.
  await resize(inner < 1500 ? 1760 : 1500, 940)
  await expect.poll(covered).toEqual({ rows: 3, hidden: [] })
  // In columns at every width from there: where their edges fall between two pixels made no difference once they fit.
  const width = await page.evaluate(() => innerWidth)
  for (let w = width; w < width + 16; w++) {
    await resize(w, 940)
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    expect(await orders.locator('table').getAttribute('class'), `Orders in a window of ${w}`).toBe('grid orders')
  }
})

test('on a new desk the strategy builder shows all four legs of an iron condor', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-groupview').filter({ has: page.locator('[data-panel="chart"]') }).getByRole('button', { name: 'Add panel' }).click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await chain.getByRole('button', { name: /Strateg|Build/ }).first().click()
  await chain.getByRole('tab', { name: 'Iron condor' }).click()
  const legs = chain.locator('.sb-legs tbody tr')
  await expect(legs).toHaveCount(4)
  for (const leg of await legs.all()) await expect(leg).toBeInViewport({ ratio: 1 })
})

test('the chart toolbar has the same height with and without a symbol', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  await expect(chart.locator('.symbol-input input')).not.toHaveValue('')
  await chart.locator('.link-picker > button').click()
  await chart.locator('.link-menu .link-none').click()
  const height = () => chart.locator('.toolbar').first().evaluate((el) => el.getBoundingClientRect().height)
  await expect(chart).toContainText('Enter a symbol')
  const heights = new Set([await height()])
  for (const s of ['AAPL', 'SPY', '/ES']) {
    await pickSymbol(chart, s)
    heights.add(await height())
  }
  expect([...heights]).toHaveLength(1)
})

test('a saved desk comes back exactly as it was, and no symbol is picked for it', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { home, server } = a
  servers.push(server)
  const file = join(home, 'state.json')
  await expect.poll(() => { try { return Object.keys(JSON.parse(readFileSync(file, 'utf8')).layouts).length } catch { return 0 } }).toBe(1)
  await a.close({ keepHome: true, keepServer: true })
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const win = (Object.values(state.layouts)[0] as any).windows[0]
  // other widths than a new desk gets, and nothing picked yet
  const columns = columnsOf(win.layout.grid.root)
  const total = columns.reduce((n, c) => n + c.size, 0)
  ;[250, total - 750, 500].forEach((w, i) => (columns[i]!.size = w))
  writeFileSync(file, JSON.stringify(state))
  const cached = join(home, 'cache.json')
  const { link, ...cache } = JSON.parse(readFileSync(cached, 'utf8'))
  expect(link?.red).toBeTruthy()
  writeFileSync(cached, JSON.stringify(cache))
  a = await launch({ home, server })
  const { page } = a
  await expectConnected(page)
  const now = async () => [await groupWidth(page, 'watchlist'), await groupWidth(page, 'ticket')]
  await expect.poll(now).toEqual([250, 500])
  await page.waitForTimeout(1500)
  expect(await now()).toEqual([250, 500])
  await expect(panel(page, 'chart').locator('.symbol-input input')).toHaveValue('')
})

test('a popped-out panel has a button back to its desk, and the last one there none that would leave it empty', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'orders').or(page.locator('.dv-tab', { hasText: 'Orders' })) })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(pop.locator('.dv-groupview')).toHaveCount(1)
  await expect(pop.getByRole('button', { name: 'Add panel' })).toBeVisible()
  await expect(pop.getByRole('button', { name: 'Move to a new window' })).toHaveCount(0)
  await expect(pop.getByRole('button', { name: 'Move back' })).toBeVisible()
  const [own] = await Promise.all([a.app.waitForEvent('window'), pop.evaluate(() => (window as any).tasty.newWindow())])
  await expect(own.locator('.dv-tab')).toHaveCount(1)
  await expect(own.getByRole('button', { name: 'Add panel' })).toBeVisible()
  await expect(own.getByRole('button', { name: /^Move/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Move to a new window' }).first()).toBeVisible()
})

test('the second click of a double click never moves a panel out of the desk', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'orders').or(page.locator('.dv-tab', { hasText: 'Orders' })) })
  const move = group.getByRole('button', { name: 'Move to a new window' })
  const b = (await move.boundingBox())!
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2]
  // the first click was on what lay over it: a dialog's button that closed the dialog
  await page.mouse.move(x, y)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await page.waitForTimeout(500)
  expect(a.app.windows()).toHaveLength(1)
  await expect(group).toHaveCount(1)
  // a click of its own does
  await Promise.all([a.app.waitForEvent('window'), move.click()])
})
